import { useEffect, useRef } from 'react';
import type { ActiveRepo, TerminalSession, Worktree } from '../../types';
import { partitionSessions } from '../../layout/sessionKinds';
import type { TabDrag } from '../../layout/tabDnd';
import type { LeafNode, TileView } from '../../layout/tileTree';
import type { TileActions } from '../../layout/useTileLayout';
import ChatPanel from '../ChatPanel';
import DebugTab from '../DebugTab';
import FilesTab from '../FilesTab';
import GitTab from '../GitTab';
import { contentKey } from '../tabs/SessionContents';
import TermPanel from '../TermPanel';

/**
 * A tile's tabbed content: files / git / term, switched by the tile header.
 * Rendered through a portal into a stable, detached host element so tree
 * restructures never remount it (which would reconnect terminal WebSockets /
 * reset Monaco).
 *
 * Views mount lazily on first visit and stay mounted afterwards (hidden with
 * display:none) — switching views must not lose editor drafts, diff tabs, or
 * terminal scrollback.
 */
export default function TileWorkspace({
  leaf,
  repo,
  worktree,
  sessions,
  actions,
}: {
  leaf: LeafNode;
  repo: ActiveRepo;
  worktree: Worktree;
  sessions: TerminalSession[] | null;
  actions: TileActions;
}) {
  const visitedRef = useRef(new Set<TileView>());
  visitedRef.current.add(leaf.view);
  const visited = visitedRef.current;

  // セッションをターミナル側とエージェント側に分ける (規則と全分岐は partitionSessions)。
  //
  // 一覧が届く前 (sessions === null。ページを読み込んだ直後) は種類を決められない —
  // レジストリーも空なので、全部が 'pty' に落ちる。この分類を各パネルに追従させると、
  // ターミナル側は SDK セッションを一度取り込んでから外すことになり (アクティブなタブが
  // 動き、存在しない PTY へ接続しに行く)、エージェント側は復元した分割を畳んでしまう。
  // そのため届くまでは追従を止める (`ready`)。復元済みのタブはその間も描画される。
  const ready = sessions !== null;
  const live = new Map((sessions ?? []).map((s) => [s.id, s]));
  const { pty: ptyIds, sdk: sdkIds } = partitionSessions(leaf.sessions, live, ready);

  // タイルの中身をクリックしたら、そのタイルにフォーカスを移す。
  //
  // React の onMouseDownCapture ではなく DOM のリスナーで拾う。React のイベントは
  // DOM ではなく React の木を辿るので、ポータルを 1 段挟むたびに届く先が変わる:
  // - このコンポーネント自体が TileGrid からのポータルなので、TilePane の
  //   onMouseDownCapture は中身のクリックを見られない (あちらはヘッダー用に残してある)
  // - ターミナルとチャットの実体は worktree の SessionContents 層が描くので、その
  //   クリックは React の木ではこのコンポーネントも通らない
  // DOM の上では、どの中身もこの要素の子孫にある。
  const rootRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef(() => actions.focusLeaf(leaf.id));
  focusRef.current = () => actions.focusLeaf(leaf.id);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onMouseDown = () => focusRef.current();
    el.addEventListener('mousedown', onMouseDown, true);
    return () => el.removeEventListener('mousedown', onMouseDown, true);
  }, []);

  // よそのタイル / ペインのセッションタブを落とされたら、持ち主をこのタイルへ移す。
  // 同じタイルの別ビューから来たドラッグ (持ち主は既にこのタイル) は受けない。
  const fromElsewhere = (drag: TabDrag) => drag.sourceLeafId !== leaf.id;
  const adopt = (drag: TabDrag) => actions.moveSession(drag.key, { leafId: leaf.id });

  return (
    <div className="tile-workspace" ref={rootRef}>
      {visited.has('files') && (
        <div className="tile-view" style={{ display: leaf.view === 'files' ? undefined : 'none' }}>
          <FilesTab root={worktree.path} leafId={leaf.id} visible={leaf.view === 'files'} />
        </div>
      )}
      {visited.has('git') && (
        <div className="tile-view" style={{ display: leaf.view === 'git' ? undefined : 'none' }}>
          <GitTab repo={repo} worktree={worktree} visible={leaf.view === 'git'} leafId={leaf.id} />
        </div>
      )}
      {visited.has('term') && (
        <div className="tile-view" style={{ display: leaf.view === 'term' ? undefined : 'none' }}>
          <TermPanel
            leafId={leaf.id}
            root={worktree.path}
            sessions={sessions}
            ownedIds={ptyIds}
            ready={ready}
            activeId={leaf.activeSession}
            visible={leaf.view === 'term'}
            onActivate={(id) => actions.setActiveSession(leaf.id, id)}
            onCloseTab={(id) => actions.closeSessionTab(leaf.id, id)}
            create={(run) => actions.openTerminal(run, leaf.id)}
            contentKeyOf={(id) => contentKey('term', id)}
            // PTY なら、CLI チャット画面で見せていたタブも受ける (こちらでは TUI で出る)
            acceptsForeign={(drag) => fromElsewhere(drag) && (drag.scope === 'term' || drag.scope === 'cli')}
            onForeignDrop={adopt}
          />
        </div>
      )}
      {visited.has('chat') && (
        <div className="tile-view" style={{ display: leaf.view === 'chat' ? undefined : 'none' }}>
          <ChatPanel
            leafId={leaf.id}
            root={worktree.path}
            sessions={sessions}
            ownedIds={sdkIds}
            activeId={leaf.activeSession}
            visible={leaf.view === 'chat'}
            onActivate={(id) => actions.setActiveSession(leaf.id, id)}
            onCloseTab={(id) => actions.closeSessionTab(leaf.id, id)}
            create={(resume) => actions.openChat(leaf.id, resume)}
            contentKeyOf={(id) => contentKey('chat', id)}
            acceptsForeign={(drag) => fromElsewhere(drag) && drag.scope === 'chat'}
            onForeignDrop={adopt}
          />
        </div>
      )}
      {visited.has('cli') && (
        <div className="tile-view" style={{ display: leaf.view === 'cli' ? undefined : 'none' }}>
          {/* CLI (PTY) の Claude をチャット画面で見せる。同じセッションは term ビューにも TUI として出る */}
          <ChatPanel
            cli
            leafId={leaf.id}
            root={worktree.path}
            sessions={sessions}
            ownedIds={ptyIds.filter((id) => live.get(id)?.claudeDetected)}
            activeId={leaf.activeSession}
            visible={leaf.view === 'cli'}
            onActivate={(id) => actions.setActiveSession(leaf.id, id)}
            onCloseTab={(id) => actions.closeSessionTab(leaf.id, id)}
            create={() => actions.openTerminal('claude', leaf.id, 'cli')}
            contentKeyOf={(id) => contentKey('cli', id)}
            // 受けるのは「落としたあと、このビューに出るタブ」だけ。このビューに出るのは
            // Claude が動いている PTY (上の ownedIds と同じ条件) なので、ここでも同じ値を見る。
            // TUI のタブ ('term') は受けない。CLI チャットのタブでも、ペインに置いている間に
            // Claude が終了していれば受けない (受けると、タブはペインから消えるのにこの
            // ビューには現れず、同じタイルのターミナルビューにだけ出る)
            acceptsForeign={(drag) =>
              fromElsewhere(drag) && drag.scope === 'cli' && live.get(drag.key)?.claudeDetected === true
            }
            onForeignDrop={adopt}
          />
        </div>
      )}
      {visited.has('debug') && (
        <div className="tile-view" style={{ display: leaf.view === 'debug' ? undefined : 'none' }}>
          <DebugTab root={worktree.path} leafId={leaf.id} visible={leaf.view === 'debug'} />
        </div>
      )}
    </div>
  );
}
