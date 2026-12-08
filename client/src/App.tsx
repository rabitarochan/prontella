import { useEffect, useMemo, useState } from 'react';
import { connectAgentEvents, useAgentEvents, waitingSessions } from './agentEvents';
import { useT } from './i18n';
import { useDeck } from './store';
import { useSearchHotkeys } from './search/useSearchHotkeys';
import type { FilesTabHandle } from './search/registry';
import type { ActiveRepo } from './types';
import AddWorktreeModal from './components/AddWorktreeModal';
import CommandPalette from './components/CommandPalette';
import DeckView from './components/DeckView';
import QuickOpenModal from './components/QuickOpenModal';
import Rail from './components/Rail';
import ScratchTermModal from './components/ScratchTermModal';
import TerminalMonitorView from './components/TerminalMonitorView';
import TimelineView from './components/TimelineView';
import VncView from './components/VncView';
import WorkspaceArea, { WorkspaceOpenDropOverlay } from './components/WorkspaceArea';
import { useMonitorView } from './layout/monitorViewStore';
import { useScratchTerm } from './layout/scratchTermStore';
import { useTimelineView } from './layout/timelineViewStore';
import { useVncView } from './layout/vncViewStore';
import { useWorkspaces } from './layout/workspacesStore';
import { usePageActivity, wirePageActivity } from './lib/pageActivity';
import { createPollLoop } from './lib/pollLoop';
import { metrics } from './metrics/core';

// 全 worktree の git 状態 (/api/repos) の更新間隔。フォーカスのあるページだけ短く、
// 別ウィンドウで眺めているだけ (可視だがフォーカスなし) なら長くする。
//
// このポーリングが運ぶのは **git の情報だけ** (ahead/behind・変更件数)。エージェントの
// ステータスはベルもタブタイトルもデッキ/サイドバーのバッジも /ws/events のプッシュから
// 導出しているので (agentStatus.ts)、ここが遅くても状態表示は一切遅れない。
//
// 4 秒だった間隔を 12 秒にしたのは、1 回の /api/repos が git を約 40 プロセス起動して
// 3〜9 秒かかり、4 秒間隔ではバックグラウンドの git がほぼ常時回りっぱなしになるため。
// 自分の操作の反映は変異直後の refresh() が即時に行うので、体感は落ちない。
const POLL_MS = 12_000;
const POLL_UNFOCUSED_MS = 15_000;

export default function App() {
  const t = useT();
  const { loaded, error, refresh, setError } = useDeck();
  // ワークスペースを画面に出しているか (false = デッキ / モニター / タイムライン / VNC)
  const shown = useWorkspaces((s) => s.doc.shown);
  const sessions = useAgentEvents((s) => s.sessions);
  const [quickOpenTarget, setQuickOpenTarget] = useState<FilesTabHandle | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [worktreeTarget, setWorktreeTarget] = useState<ActiveRepo | null>(null);
  const vncActive = useVncView((s) => s.active);
  const vncVisited = useVncView((s) => s.visited);
  const setVncActive = useVncView((s) => s.setActive);
  const monitorActive = useMonitorView((s) => s.active);
  const setMonitorActive = useMonitorView((s) => s.setActive);
  const timelineActive = useTimelineView((s) => s.active);
  const setTimelineActive = useTimelineView((s) => s.setActive);
  const scratchVisited = useScratchTerm((s) => s.visited);
  const scratchHome = useScratchTerm((s) => s.homeDir);
  const toggleScratch = useScratchTerm((s) => s.toggle);
  useSearchHotkeys(setQuickOpenTarget);

  // Ctrl+K = グローバルコマンドパレット。Ctrl+P (ファイル検索) と同じ流儀:
  // ターミナルフォーカス中はシェルの Ctrl+K を奪わない。capture で Monaco より先に拾う。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'k') return;
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      e.preventDefault();
      e.stopPropagation();
      setPaletteOpen((v) => !v);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Ctrl+@ = 一時ターミナル (どの workspace にも属さない、ホームで開く PTY)。
  // VS Code の統合ターミナルと同じ打鍵で、US 配列の Ctrl+` も同じ動作にする。
  //
  // Ctrl+K と違い **ターミナルフォーカス中でも横取りする**: フォーカスが
  // xterm にある状態から閉じられる必要があるため (VS Code も横取りする)。
  // Shift は弾かない — US 配列では '@' に Shift が要る。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key !== '@' && e.key !== '`') return;
      e.preventDefault();
      e.stopPropagation();
      toggleScratch();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [toggleScratch]);

  useEffect(() => {
    connectAgentEvents();
    wirePageActivity();
    // ホームディレクトリーを先に引いておく (一時ターミナルの cwd。ベル経由で
    // ホームのセッションへ飛ぶ経路でもパスが要る)。
    void useScratchTerm.getState().loadHomeDir();
    // 非表示 = 停止 (サーバー側の git.exe 起動を抑える) / 可視かつフォーカスあり = POLL_MS /
    // 可視だがフォーカスなし (別ウィンドウで眺めているだけ) = POLL_UNFOCUSED_MS。
    //
    // setInterval ではなくチェーン式 (前回が終わってから次を予約) にしているのは、
    // /api/repos が間隔より長くかかると setInterval ではリクエストが無限に積み上がり、
    // 実測で in-flight 21 本・1 リクエスト 40 秒超まで悪化したため (lib/pollLoop.ts 参照)。
    const loop = createPollLoop({
      // reuseInFlight を渡してよいのはポーラーだけ。変異直後の refresh が進行中の
      // 取得に相乗りすると古い状態を表示する (store.ts の refresh のコメント参照)。
      run: () => {
        metrics.count('repos.poll.tick', 1, { act: usePageActivity.getState().active ? 'active' : 'inactive' });
        return refresh({ reuseInFlight: true });
      },
      delayMs: () => {
        if (document.visibilityState === 'hidden') return 0;
        return usePageActivity.getState().active ? POLL_MS : POLL_UNFOCUSED_MS;
      },
    });
    // start() が初回の即時 refresh を兼ねる。
    loop.start();
    // apply(kick) = 間隔が変わる契機。kick=true で即 1 回 refresh する (再表示・フォーカス復帰)。
    const onVisibilityChange = () => loop.apply(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unsubscribe = usePageActivity.subscribe((s) => loop.apply(s.active));
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribe();
      loop.stop();
    };
  }, [refresh]);

  // タブタイトルにバッジ: 他のタブで作業中でも確認待ちの発生が分かる
  const waitingCount = useMemo(() => waitingSessions(sessions).length, [sessions]);
  useEffect(() => {
    document.title =
      waitingCount > 0 ? t('app.titleWaiting', { n: waitingCount }) : 'Mori';
  }, [waitingCount, t]);

  // main 領域に出すものは 1 つ: ワークスペース / VNC / モニター / タイムライン / デッキ。
  // ワークスペースを出したら (worktree を開いた・タブを切り替えた) VNC モードを抜ける —
  // 左の一覧の操作が常に優先。VncView 自体は visited 維持で display:none にするだけなので
  // RFB 接続は生存する。
  useEffect(() => {
    if (shown && vncActive) setVncActive(false);
  }, [shown, vncActive, setVncActive]);

  // ターミナルモニターも同じ規則。VNC とは排他で、両方が保存状態に
  // 残っていた場合 (通常は layout/mainMode が防ぐ) は VNC を優先しモニターを降ろす。
  useEffect(() => {
    if (monitorActive && (shown || vncActive)) setMonitorActive(false);
  }, [shown, vncActive, monitorActive, setMonitorActive]);

  // タイムラインビューも同じ規則。優先順位は VNC > モニター > タイムライン。
  useEffect(() => {
    if (timelineActive && (shown || vncActive || monitorActive)) setTimelineActive(false);
  }, [shown, vncActive, monitorActive, timelineActive, setTimelineActive]);

  const vncVisible = loaded && vncActive && !shown;

  return (
    <div className="app">
      {/* タイトルバー統合 (html.wco) のときだけ表示される、最上段のドラッグ領域。
          ボタン等の no-drag が後から差し引けるよう、DOM の先頭に置く */}
      <div className="wco-drag" aria-hidden />
      <Rail onOpenPalette={() => setPaletteOpen(true)} />
      <main className="app-main">
        {error && (
          <div className="main-error" onClick={() => setError(null)} title={t('common.clickToDismiss')}>
            ⚠ {error}
          </div>
        )}
        {!loaded ? (
          <div className="placeholder">{t('common.loading')}</div>
        ) : shown ? (
          // ワークスペース (タブで切り替える、worktree のタイルのグリッド)。デッキ等を
          // 出しているあいだは外す — 並びは保存されていて、戻れば同じ並びで開き直す。
          // 外すのは、モニターが同じターミナルへ別に接続するため (同じ端末を 2 か所で
          // 開いたまま、大きさの取り合いをさせない)
          <WorkspaceArea />
        ) : vncActive ? null : monitorActive ? (
          <TerminalMonitorView />
        ) : timelineActive ? (
          <TimelineView />
        ) : (
          <DeckView />
        )}
        {/* VNC ビューはワークスペースの出し入れの影響を受けない main 直下の兄弟に置き、
            一度入ったらモードを抜けても unmount しない
            (display:none 保持が RFB 接続の生存条件)。 */}
        {vncVisited && <VncView visible={vncVisible} />}
        {/* ワークスペースを出していないあいだの、一覧からのドラッグの落とし先
            (出しているあいだは各タイルが落とし先になる) */}
        {loaded && !shown && <WorkspaceOpenDropOverlay />}
      </main>
      {quickOpenTarget && (
        <QuickOpenModal target={quickOpenTarget} onClose={() => setQuickOpenTarget(null)} />
      )}
      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onOpenQuickOpen={setQuickOpenTarget}
          onAddWorktree={setWorktreeTarget}
        />
      )}
      {worktreeTarget && (
        <AddWorktreeModal repo={worktreeTarget} onClose={() => setWorktreeTarget(null)} />
      )}
      {/* 一時ターミナル: 一度開いたら閉じてもアンマウントしない (xterm の接続と
          スクロールバックを保つ)。main の外に置くので worktree 切替でも生き残る。 */}
      {scratchVisited && scratchHome && <ScratchTermModal homeDir={scratchHome} />}
    </div>
  );
}
