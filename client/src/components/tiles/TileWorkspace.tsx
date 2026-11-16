import { useRef } from 'react';
import type { ActiveRepo, TerminalSession, Worktree } from '../../types';
import { partitionSessions } from '../../layout/sessionKinds';
import type { LeafNode, TileView } from '../../layout/tileTree';
import type { TileActions } from '../../layout/useTileLayout';
import ChatPanel from '../ChatPanel';
import DebugTab from '../DebugTab';
import FilesTab from '../FilesTab';
import GitTab from '../GitTab';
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

  return (
    // TileWorkspace is rendered through TileGrid's createPortal (a React sibling of
    // TilePane, not a descendant — React's synthetic events walk the fiber return path,
    // not the DOM tree), so TilePane's own onMouseDownCapture (:74) never sees clicks
    // inside this portal. Duplicate the same capture-phase focus handler here so clicking
    // tile content (FilesTab / GitTab / TermPanel) focuses the leaf too; TilePane's
    // handler stays for header clicks (tabs/split/close), which are outside the portal.
    <div className="tile-workspace" onMouseDownCapture={() => actions.focusLeaf(leaf.id)}>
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
