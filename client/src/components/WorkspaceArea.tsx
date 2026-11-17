// ワークスペースの表示: ヘッダー (ワークスペースのタブ) と、その下のタイルのグリッド。
//
// ワークスペースは複数あり、ヘッダーのタブで切り替える。一度出したワークスペースは、裏に
// 回っても中身 (ターミナルの画面、開いているファイル、エージェントの会話) をそのまま残す —
// 外さずに隠すだけなので、戻れば続きから使える。まだ一度も出していないワークスペースは
// 作らない (リロード直後に、見ていないワークスペースのぶんまで作らない)。
//
// 文書の規則は layout/workspaces.ts、保存と復元は layout/workspacesStore.ts。

import { useEffect, useRef, useState } from 'react';
import { pruneEditorState } from '../editorState';
import { useT } from '../i18n';
import { useAllSessions } from '../layout/allSessions';
import { pruneSessionGroupsState } from '../layout/sessionGroupsState';
import { useWorkspaceTiles } from '../layout/useWorkspaceTiles';
import { useWorkspaceDnd } from '../layout/workspaceDnd';
import { allLeaves, sliceIdsByRoot } from '../layout/workspaces';
import {
  arrangeWorktreeTile,
  reconcileSessions,
  requestTileFocus,
  savedSliceIds,
  useWorkspaces,
} from '../layout/workspacesStore';
import { clearActiveWorktreeCommands, setActiveWorktreeCommands } from '../layout/worktreeCommands';
import { reportTileCount } from '../metrics/core';
import type { TerminalSession } from '../types';
import { SessionContentsProvider } from './tabs/SessionContents';
import TileGrid from './tiles/TileGrid';
import WorkspaceHeader from './WorkspaceHeader';

function sameIds(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

// ワークスペース 1 つぶん。モジュールトップレベルに置く (親の再レンダーで identity が
// 変わると中身ごと作り直される。pj-client-ui-state §1)。
function WorkspaceView({
  workspaceId,
  sessions,
  visible,
}: {
  workspaceId: string;
  sessions: TerminalSession[] | null;
  /** このワークスペースが画面に出ているか。 */
  visible: boolean;
}) {
  const tiles = useWorkspaceTiles(workspaceId, sessions);
  const hasTiles = tiles.layout.root !== null;

  // コマンドパレット (Ctrl+K) に「Claude 起動」とペインの開閉を提供する。宛先は
  // フォーカスのあるタイルなので、タイルが 1 枚も無いあいだは出さない。
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  useEffect(() => {
    if (!visible || !hasTiles) return;
    setActiveWorktreeCommands({
      key: workspaceId,
      launchClaude: () => void tilesRef.current.openTerminal('claude'),
      togglePane: (side) => {
        const { focusedLeafId, togglePane } = tilesRef.current;
        if (!focusedLeafId) return;
        togglePane(focusedLeafId, side);
        // パレットが閉じるとキーボードはどこにも無くなる。開閉したタイルへ返す
        // (返さないと、ペインを開いた直後の打鍵がどこにも入らない)
        requestTileFocus();
      },
    });
    return () => clearActiveWorktreeCommands(workspaceId);
  }, [visible, hasTiles, workspaceId]);

  return (
    // ターミナルとチャットの実体はワークスペースに 1 つの層が描く。タイルの本体 / ペインの
    // 間でタブを動かしても中身が作り直されないようにするため (SessionContents.tsx)。
    <SessionContentsProvider sessions={sessions}>
      <div className="ws-body">
        <TileGrid sessions={sessions} actions={tiles} visible={visible} />
      </div>
    </SessionContentsProvider>
  );
}

export default function WorkspaceArea() {
  const doc = useWorkspaces((s) => s.doc);

  // 全 worktree のセッション。一覧が届く / 変わるたびに、置き場の決まっていないセッションを
  // 同じ worktree のタイルへ入れる (最初の 1 回は、もう生きていないものを落とす)。
  const sessions = useAllSessions();
  useEffect(() => {
    if (sessions) reconcileSessions(sessions);
  }, [sessions]);

  // 一度出したワークスペースだけを作り、以後は隠すだけにする
  const visitedRef = useRef(new Set<string>());
  visitedRef.current.add(doc.activeId);
  for (const id of visitedRef.current) {
    if (!doc.workspaces.some((w) => w.id === id)) visitedRef.current.delete(id);
  }

  // 開いているファイルやタブの並びは、worktree のパスごとの保存データに、タイル / ペインの
  // id をキーにして入っている。タイルやペインが消えたら、その id のぶんを捨てる。
  //
  // 文書を書き換えた瞬間 (ストアの中) ではなく、描画のあとの effect でやる。消えたタイルの
  // 中身は、外れるときに自分の状態を保存し直す (ファイルパネルやタブパネルの cleanup)。
  // その前に捨てても、直後に書き戻されて残ってしまう。effect の実行順は「外れる子の
  // cleanup → 親の effect」なので、ここなら保存し直されたあとに捨てられる。
  //
  // 触るのは、タイルの顔ぶれが変わった worktree だけ (フォーカスの移動や境目のドラッグの
  // たびに保存データを読み直さない)。文書にタイルが 1 枚も無い worktree は、前回までに
  // タイルがあった場合だけ対象にする。
  //
  // 残すのは、文書にあるタイルのぶんと、**画面から外して取ってあるタイル**のぶん
  // (ワークスペースを閉じた / repo をアーカイブしたときのタイル。workspacesStore の
  // parkTilesWhere)。後者を捨てると、取っておいた意味が無くなる — 開き直しても、開いていた
  // ファイルと未保存の編集が戻らない。
  const prevSliceIdsRef = useRef<Map<string, string[]> | null>(null);
  useEffect(() => {
    const next = sliceIdsByRoot(doc);
    const prev = prevSliceIdsRef.current;
    prevSliceIdsRef.current = next;
    for (const root of new Set([...(prev?.keys() ?? []), ...next.keys()])) {
      const ids = next.get(root) ?? [];
      if (prev && sameIds(prev.get(root), ids)) continue;
      const keep = [...ids, ...savedSliceIds(root)];
      pruneEditorState(root, keep);
      pruneSessionGroupsState(root, keep);
    }
    reportTileCount(allLeaves(doc).length);
  }, [doc]);

  // 画面はタブの並び (doc.workspaces) ではなく、id の順で置く。画面は同じ場所に重ねて
  // あるので、並びは見た目に関係ない。タブの並びに合わせると、タブを並べ替えるたびに
  // React が画面を一覧の中で動かす。動かされた部品は、開発モード (StrictMode) では effect を
  // 片付けて作り直される — エディターのライブラリー (@monaco-editor/react) は片付けで
  // エディターを破棄したまま作り直さず、破棄済みのエディターを触って画面ごと落ちる
  // (「InstantiationService has been disposed」。先頭へ動かすと、動かしていない画面まで
  // 全部が動いた扱いになる)。本番でも、動かせば DOM から一度外れてフォーカスが落ちる。
  // タイルの中身を id の順で描いている (TileGrid) のと同じ理由。
  const pages = doc.workspaces
    .filter((w) => visitedRef.current.has(w.id))
    .sort((a, b) => a.id.localeCompare(b.id));

  return (
    <div className="ws-area">
      <WorkspaceHeader sessions={sessions} />
      <div className="ws-stack">
        {pages.map((w) => (
          <div key={w.id} className="ws-page" data-workspace={w.id} hidden={w.id !== doc.activeId}>
            <WorkspaceView workspaceId={w.id} sessions={sessions} visible={w.id === doc.activeId} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * ワークスペースを表示していないとき (デッキ / モニター / タイムライン) の落とし先。
 * 一覧から worktree をドラッグしているあいだだけメイン領域を覆い、落とすとその worktree を
 * 開く (クリックしたのと同じ)。
 */
export function WorkspaceOpenDropOverlay() {
  const t = useT();
  const dragging = useWorkspaceDnd((s) => s.dragging);
  const dndEnd = useWorkspaceDnd((s) => s.end);
  const [over, setOver] = useState(false);
  if (!dragging) return null;
  return (
    <div
      className={`ws-open-drop ${over ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        dndEnd();
        arrangeWorktreeTile(dragging);
      }}
    >
      <span>{t('workspace.dropToOpen')}</span>
    </div>
  );
}
