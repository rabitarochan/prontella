import { useEffect, useRef } from 'react';
import { useT } from '../i18n';
import type { ActiveRepo, Worktree } from '../types';
import { findLeaf, leaves } from '../layout/tileTree';
import { useTerminalSessions } from '../layout/useTerminalSessions';
import { useTileLayout } from '../layout/useTileLayout';
import {
  clearActiveWorktreeCommands,
  setActiveWorktreeCommands,
} from '../layout/worktreeCommands';
import { useAgentStatusResolver } from '../agentEvents';
import OpenInEditorButton from './OpenInEditorButton';
import StatusBadge from './StatusBadge';
import { SessionContentsProvider } from './tabs/SessionContents';
import TileGrid from './tiles/TileGrid';

/**
 * Worktree のメインビュー: 全面が分割・リサイズできるタイルグリッド。
 * ヘッダーはパンくず (repo / branch / 状態) とレイアウトのボタンのみ。
 * fetch/pull/push は GitTab の同期バーへ、Claude 起動はターミナルパネルへ移設済み (P8-2)。
 *
 * このコンポーネントは worktree 1 つぶんの画面として自己完結させてある (状態は
 * worktree のパスをキーに持つ)。
 */
export default function WorktreeView({ repo, worktree }: { repo: ActiveRepo; worktree: Worktree }) {
  const t = useT();
  // エージェント状態は /ws/events のプッシュから導出する (ポーリング間隔に依存させない)。
  const agentStatus = useAgentStatusResolver();
  const { sessions, create, createAgent, kill } = useTerminalSessions(worktree.path);
  const tiles = useTileLayout(worktree.path, sessions, create, kill, createAgent);

  // コマンドパレット (Ctrl+K) に「Claude 起動」とペインの開閉を提供する。tiles は
  // 毎レンダー新しいオブジェクトになり得るので ref 経由で最新を参照し、登録は path 単位。
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  useEffect(() => {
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
  }, [worktree.path]);

  return (
    // ターミナルとチャットの実体は worktree に 1 つの層が描く。タイルの本体 / ペインの間で
    // タブを動かしても中身が作り直されないようにするため (SessionContents.tsx)。
    <SessionContentsProvider root={worktree.path} sessions={sessions}>
      <div className="wt-view">
        <div className="wt-header">
          <div className="wt-header-info">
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
          </div>
        </div>
        <div className="wt-body">
          <TileGrid repo={repo} worktree={worktree} sessions={sessions} actions={tiles} />
        </div>
      </div>
    </SessionContentsProvider>
  );
}
