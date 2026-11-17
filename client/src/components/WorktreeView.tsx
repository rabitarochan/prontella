import { useEffect, useMemo, useRef } from 'react';
import { GripVertical } from 'lucide-react';
import { useT } from '../i18n';
import type { ActiveRepo, Worktree } from '../types';
import { findLeaf, leaves } from '../layout/tileTree';
import { useTerminalSessions } from '../layout/useTerminalSessions';
import { useTileLayout } from '../layout/useTileLayout';
import { useWorkspaceDnd, WORKSPACE_DRAG_MIME } from '../layout/workspaceDnd';
import {
  clearActiveWorktreeCommands,
  setActiveWorktreeCommands,
} from '../layout/worktreeCommands';
import { useAgentStatusResolver } from '../agentEvents';
import { useDeck } from '../store';
import OpenInEditorButton from './OpenInEditorButton';
import StatusBadge from './StatusBadge';
import { SessionContentsProvider } from './tabs/SessionContents';
import TileGrid from './tiles/TileGrid';

/**
 * worktree 1 つぶんの画面: ヘッダー (repo / branch / 状態 / 画面の操作) と、全面が分割・
 * リサイズできるタイルグリッド。fetch/pull/push は GitTab の同期バーへ、Claude 起動は
 * ターミナルパネルへ移設済み (P8-2)。
 *
 * 画面は並べて開ける (WorkspaceGrid)。そのため状態はすべて worktree のパスをキーに
 * 自己完結させてあり、「いま表示中の worktree」を外から読まない。並んでいる画面のうち
 * どれにフォーカスがあるかだけを `focused` で受け取る — キー入力やコマンドの宛先を
 * 1 つに決めるため (コマンドパレットへの登録、ターミナルの自動フォーカス)。
 */
export default function WorktreeView({
  repo,
  worktree,
  focused,
}: {
  repo: ActiveRepo;
  worktree: Worktree;
  /** 並んでいる worktree 画面のうち、この画面にフォーカスがあるか。 */
  focused: boolean;
}) {
  const t = useT();
  // エージェント状態は /ws/events のプッシュから導出する (ポーリング間隔に依存させない)。
  const agentStatus = useAgentStatusResolver();
  const { sessions, create, createAgent, kill } = useTerminalSessions(worktree.path);
  const tiles = useTileLayout(worktree.path, sessions, create, kill, createAgent);
  const select = useDeck((s) => s.select);
  const closeWorktree = useDeck((s) => s.closeWorktree);
  const dndStart = useWorkspaceDnd((s) => s.start);
  const dndEnd = useWorkspaceDnd((s) => s.end);
  const self = useMemo(() => ({ repoId: repo.id, worktreePath: worktree.path }), [repo.id, worktree.path]);

  // 画面の中のどこかを押したら、この画面へフォーカスを移す。
  //
  // React の onMouseDownCapture ではなく DOM のリスナーで拾う: タイルの中身もターミナルの
  // 実体もポータルで描いていて、React のイベントはポータルを挟むたびに届く先が変わる。
  // DOM の上では、どの中身もこの要素の子孫にある (TileWorkspace と同じ理由)。
  // 既にフォーカスがあれば select は何もしない (保存も再描画もしない)。
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onMouseDown = () => select(self);
    el.addEventListener('mousedown', onMouseDown, true);
    return () => el.removeEventListener('mousedown', onMouseDown, true);
  }, [select, self]);

  // コマンドパレット (Ctrl+K) に「Claude 起動」とペインの開閉を提供する。登録先は 1 つ
  // なので、フォーカスのある画面だけが登録する。tiles は毎レンダー新しいオブジェクトに
  // なり得るので ref 経由で最新を参照する。
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  useEffect(() => {
    if (!focused) return;
    setActiveWorktreeCommands({
      path: worktree.path,
      launchClaude: () => void tilesRef.current.openTerminal('claude'),
      // ペインはタイルごと。パレットからは、フォーカス中のタイル (無ければ先頭) のものを開閉する
      togglePane: (side) => {
        const { layout, focusedLeafId, togglePane } = tilesRef.current;
        const target =
          (focusedLeafId && findLeaf(layout.root, focusedLeafId)) || leaves(layout.root)[0];
        if (target) togglePane(target.id, side);
      },
    });
    return () => clearActiveWorktreeCommands(worktree.path);
  }, [focused, worktree.path]);

  return (
    // ターミナルとチャットの実体は worktree に 1 つの層が描く。タイルの本体 / ペインの間で
    // タブを動かしても中身が作り直されないようにするため (SessionContents.tsx)。
    <SessionContentsProvider root={worktree.path} sessions={sessions} focused={focused}>
      <div className={`wt-view ${focused ? 'focused' : ''}`} ref={rootRef}>
        <div className="wt-header">
          <div className="wt-header-info">
            {/* 画面ごと動かす持ち手。ヘッダー全体を持ち手にしないのは、ブランチ名を
                選択してコピーできるままにするため。画面が 1 つのときは CSS で隠す */}
            <span
              className="wt-drag-handle"
              title={t('workspace.dragHint')}
              draggable
              onDragStart={(e) => {
                // dragover 中は getData が読めない (protected mode) ため値は使わないが、
                // Firefox はデータ 0 個だとドラッグ自体を開始しない
                e.dataTransfer.setData(WORKSPACE_DRAG_MIME, worktree.path);
                e.dataTransfer.effectAllowed = 'move';
                dndStart(self);
              }}
              onDragEnd={dndEnd}
            >
              <GripVertical />
            </span>
            <span className="wt-header-repo">{repo.name}</span>
            <span className="wt-crumb-sep">/</span>
            <span className="wt-header-branch">
              {repo.gitMode === 'none'
                ? t('common.noGit')
                : (worktree.branch ?? t('common.detached', { head: worktree.head }))}
            </span>
            <StatusBadge status={agentStatus(worktree)} />
          </div>
          <div className="wt-header-actions">
            <OpenInEditorButton dir={worktree.path} />
            <button
              className="icon-btn layout-equalize"
              title={t('wt.equalizeLayout')}
              onClick={() => tiles.equalize()}
            >
              <span className="codicon codicon-layout" />
            </button>
            {/* 画面を閉じるだけ。ターミナルやエージェントは動き続け、開いていたファイルと
                未保存の編集も保存されている (一覧から選び直せば戻る) */}
            <button
              className="icon-btn"
              title={t('workspace.closeView')}
              onClick={() => closeWorktree(worktree.path)}
            >
              <span className="codicon codicon-close" />
            </button>
          </div>
        </div>
        <div className="wt-body">
          <TileGrid repo={repo} worktree={worktree} sessions={sessions} actions={tiles} />
        </div>
      </div>
    </SessionContentsProvider>
  );
}
