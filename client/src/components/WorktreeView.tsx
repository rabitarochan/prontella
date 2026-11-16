import { useCallback, useEffect, useRef, useState } from 'react';
import { useT, type StringKey } from '../i18n';
import type { ActiveRepo, Worktree } from '../types';
import type { PaneSide } from '../layout/tileTree';
import { useTerminalSessions } from '../layout/useTerminalSessions';
import { useTileLayout } from '../layout/useTileLayout';
import {
  clearActiveWorktreeCommands,
  setActiveWorktreeCommands,
} from '../layout/worktreeCommands';
import { useAgentStatusResolver } from '../agentEvents';
import OpenInEditorButton from './OpenInEditorButton';
import PaneFrame from './panes/PaneFrame';
import SidePane from './panes/SidePane';
import StatusBadge from './StatusBadge';
import { SessionContentsProvider } from './tabs/SessionContents';
import TileGrid from './tiles/TileGrid';

/** ヘッダーの開閉ボタン (下 → 右の順。VS Code のレイアウトボタンと同じ並び)。 */
const PANE_TOGGLES: { side: PaneSide; icon: string; openKey: StringKey; closeKey: StringKey }[] = [
  { side: 'bottom', icon: 'layout-panel', openKey: 'pane.openBottom', closeKey: 'pane.closeBottom' },
  { side: 'right', icon: 'layout-sidebar-right', openKey: 'pane.openRight', closeKey: 'pane.closeRight' },
];

/**
 * Worktree のメインビュー: 分割・リサイズできるタイルグリッドと、その外側に付く
 * 右ペイン / 下ペイン。ヘッダーはパンくず (repo / branch / 状態) とレイアウトのボタンのみ。
 * fetch/pull/push は GitTab の同期バーへ、Claude 起動はターミナルパネルへ移設済み (P8-2)。
 *
 *   ┌───────────────┬───────┐
 *   │ タイルグリッド │       │   右ペインは全高、下ペインはタイルグリッドの下だけ。
 *   ├───────────────┤ 右    │   どちらも閉じると中身を生かしたまま隠れる (最小化)。
 *   │ 下ペイン       │ ペイン │
 *   └───────────────┴───────┘
 *
 * このコンポーネントは worktree 1 つぶんの作業場として自己完結させてある (状態は
 * worktree のパスをキーに持つ)。将来は複数の worktree を並べて開く。
 */
export default function WorktreeView({ repo, worktree }: { repo: ActiveRepo; worktree: Worktree }) {
  const t = useT();
  // エージェント状態は /ws/events のプッシュから導出する (ポーリング間隔に依存させない)。
  const agentStatus = useAgentStatusResolver();
  const { sessions, create, createAgent, kill } = useTerminalSessions(worktree.path);
  const tiles = useTileLayout(worktree.path, sessions, create, kill, createAgent);
  const panes = tiles.layout.panes;

  // 閉じているペインのボタンに出す、タブの枚数 (ファイルタブはペインの中にしか無いので、
  // ペイン側から知らせてもらう)。
  const [tabCounts, setTabCounts] = useState<Record<PaneSide, number>>({ right: 0, bottom: 0 });
  const onTabCount = useCallback((side: PaneSide, count: number) => {
    setTabCounts((prev) => (prev[side] === count ? prev : { ...prev, [side]: count }));
  }, []);

  // コマンドパレット (Ctrl+K) に「Claude 起動」とペインの開閉を提供する。tiles は
  // 毎レンダー新しいオブジェクトになり得るので ref 経由で最新を参照し、登録は path 単位。
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  useEffect(() => {
    setActiveWorktreeCommands({
      path: worktree.path,
      launchClaude: () => void tilesRef.current.openTerminal('claude'),
      togglePane: (side) => tilesRef.current.togglePane(side),
    });
    return () => clearActiveWorktreeCommands(worktree.path);
  }, [worktree.path]);

  return (
    // ターミナルとチャットの実体は worktree に 1 つの層が描く。タイル / ペインの間で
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
            {PANE_TOGGLES.map(({ side, icon, openKey, closeKey }) => {
              const open = panes[side].open;
              const count = tabCounts[side];
              const label = t(open ? closeKey : openKey);
              return (
                <button
                  key={side}
                  className={`icon-btn pane-toggle ${open ? 'active' : ''}`}
                  title={count > 0 ? `${label} — ${t('pane.tabCount', { n: count })}` : label}
                  aria-pressed={open}
                  onClick={() => tiles.togglePane(side)}
                >
                  <span className={`codicon codicon-${icon}${open ? '' : '-off'}`} />
                  {/* 閉じているあいだも中身は生きている。何枚あるかを見せておく */}
                  {!open && count > 0 && <span className="pane-toggle-count">{count}</span>}
                </button>
              );
            })}
          </div>
        </div>
        <div className="wt-body">
          <div className="wt-main-col">
            <div className="wt-center">
              <TileGrid repo={repo} worktree={worktree} sessions={sessions} actions={tiles} />
            </div>
            <PaneFrame
              side="bottom"
              open={panes.bottom.open}
              size={panes.bottom.size}
              onResize={(size) => tiles.resizePane('bottom', size)}
            >
              {/* key: レイアウト初期化でペインの id が替わったら、中身ごと作り直す
                  (ファイルタブとグループ分割は id をキーに保存されている) */}
              <SidePane
                key={panes.bottom.id}
                side="bottom"
                root={worktree.path}
                pane={panes.bottom}
                sessions={sessions}
                actions={tiles}
                onTabCount={onTabCount}
              />
            </PaneFrame>
          </div>
          <PaneFrame
            side="right"
            open={panes.right.open}
            size={panes.right.size}
            onResize={(size) => tiles.resizePane('right', size)}
          >
            <SidePane
              key={panes.right.id}
              side="right"
              root={worktree.path}
              pane={panes.right}
              sessions={sessions}
              actions={tiles}
              onTabCount={onTabCount}
            />
          </PaneFrame>
        </div>
      </div>
    </SessionContentsProvider>
  );
}
