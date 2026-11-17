import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, Bug, FileText, GitBranch, GripVertical, MessageSquare, Terminal } from 'lucide-react';
import { useT, type StringKey } from '../../i18n';
import type { ActiveRepo, AgentStatus, TerminalSession, Worktree } from '../../types';
import { sessionKind } from '../../layout/sessionKinds';
import { zoneFromPoint } from '../../layout/dropZones';
import { usePaneTabCounts } from '../../layout/paneTabCounts';
import type { TileActions, TileDropZone } from '../../layout/tileActions';
import { LEAD_SLOT_SUFFIX, useTileBarSlots } from '../../layout/tileBarSlots';
import { useTileDnd } from '../../layout/tileDnd';
import { paneSessionIds, type LeafNode, type PaneSide, type TileView } from '../../layout/tileTree';
import { useWorkspaceDnd } from '../../layout/workspaceDnd';
import { useWorkspaces } from '../../layout/workspacesStore';
import { useConfirm } from '../ConfirmDialog';
import StatusBadge from '../StatusBadge';

const VIEWS: { view: TileView; labelKey: StringKey; Icon: typeof FileText }[] = [
  { view: 'files', labelKey: 'tile.viewFiles', Icon: FileText },
  { view: 'git', labelKey: 'tile.viewGit', Icon: GitBranch },
  { view: 'term', labelKey: 'tile.viewTerm', Icon: Terminal },
  { view: 'chat', labelKey: 'tile.viewChat', Icon: MessageSquare },
  { view: 'cli', labelKey: 'tile.viewCli', Icon: Bot },
  { view: 'debug', labelKey: 'tile.viewDebug', Icon: Bug },
];

/** ペインの開閉ボタン (下 → 右の順。VS Code のレイアウトボタンと同じ並び)。 */
const PANE_TOGGLES: { side: PaneSide; icon: string; openKey: StringKey; closeKey: StringKey }[] = [
  { side: 'bottom', icon: 'layout-panel', openKey: 'pane.openBottom', closeKey: 'pane.closeBottom' },
  { side: 'right', icon: 'layout-sidebar-right', openKey: 'pane.openRight', closeKey: 'pane.closeRight' },
];

/** タイル内セッションの「最も注意が必要な」ステータス (デッキのカードと同じ優先順)。 */
function aggregateStatus(leaf: LeafNode, sessions: TerminalSession[] | null): AgentStatus | null {
  // ペインに置いたセッションもこのタイルのもの (畳んだタイルのドットで、ペインの
  // エージェントが確認待ちになったことが分かるように)
  const ids = new Set([...leaf.sessions, ...paneSessionIds(leaf)]);
  const owned = (sessions ?? []).filter((s) => ids.has(s.id));
  if (owned.length === 0) return null;
  const order: AgentStatus[] = ['waiting', 'busy', 'idle', 'shell'];
  for (const status of order) {
    if (owned.some((s) => s.status === status)) return status;
  }
  return null;
}

// 打鍵を受ける要素。Monaco (EditContext 版) は .native-edit-context で受ける — 隣にある
// textarea (.ime-text-area) は IME 用で、そこへ移しても 1 文字も入らない (一覧から
// エディターのタイルへ移ると、打鍵がどこにも入らなかった)。ターミナル (xterm) と
// チャットの入力欄、EditContext を使わない Monaco は textarea。
const TYPING_TARGETS = ['.native-edit-context', 'textarea:not(.ime-text-area)'];

// タイルごとの、最後に打鍵を受けていた要素 (タイルへ戻ってきたとき、そこへ返す)
const lastTypedIn = new WeakMap<HTMLElement, HTMLElement>();

const isShown = (el: HTMLElement) => el.offsetParent !== null;

/**
 * タイルの中で打鍵を受ける先: 最後にそのタイルで使っていた入力欄 (ターミナル / エディター /
 * チャット)、無ければ見えている最初の入力欄 (エディターを先に探す)。
 */
function typingTarget(host: HTMLElement): HTMLElement | undefined {
  const last = lastTypedIn.get(host);
  if (last && host.contains(last) && isShown(last)) return last;
  for (const selector of TYPING_TARGETS) {
    const found = Array.from(host.querySelectorAll<HTMLElement>(selector)).find(isShown);
    if (found) return found;
  }
  return undefined;
}

/**
 * タイルの中へキーボードの入力先を移す: 入力欄があればそこ、無ければタイルそのもの。
 * タイルそのものへ移すだけでも、打鍵が前にいたタイルのターミナルへ入り続けるのは止まる。
 */
function focusInto(host: HTMLElement): void {
  (typingTarget(host) ?? host).focus({ preventScroll: true });
}

/**
 * Tile chrome: the header carries the tile's worktree (repo / branch), the
 * slot the active view fills, the pane toggles and the split/close actions.
 * The body adopts the leaf's stable host element. TilePane itself may be
 * remounted freely by geometry changes — appendChild of the already-parented
 * host is just a move.
 *
 * worktree ごとの見出しは無い。どの worktree のタイルかは、ここのヘッダーが示す。
 */
export default function TilePane({
  leaf,
  repo,
  worktree,
  sessions,
  focused,
  minimized,
  maximized,
  actions,
  host,
}: {
  leaf: LeafNode;
  /** このタイルの worktree (一覧に見つからなければ null)。見出しの表示にだけ使う。 */
  repo: ActiveRepo | null;
  worktree: Worktree | null;
  sessions: TerminalSession[] | null;
  focused: boolean;
  /** 畳まれている: ヘッダー (縦に細いときは縦レール) だけを出し、本文は隠す。
   *  host は DOM に残したままなので xterm / Monaco のインスタンスは生き残る。 */
  minimized: boolean;
  /** このタイルだけが展開中 = 最大化状態。ボタンが「復元」に変わる。 */
  maximized: boolean;
  actions: TileActions;
  host: HTMLDivElement;
}) {
  const t = useT();
  const { confirm: confirmDialog, dialog } = useConfirm();
  const setSlot = useTileBarSlots((s) => s.setSlot);
  const clearSlot = useTileBarSlots((s) => s.clearSlot);
  // 閉じているペインに置いてあるタブの枚数 (中身は生きている)。ペインの中身が知らせてくる
  const paneCounts: Record<PaneSide, number> = {
    right: usePaneTabCounts((s) => s.counts[leaf.panes.right.id] ?? 0),
    bottom: usePaneTabCounts((s) => s.counts[leaf.panes.bottom.id] ?? 0),
  };

  // ドラッグ中は、落とし先になる全タイルに 5 ゾーンのオーバーレイを出す (VS Code のタブ DnD と
  // 同じ UX)。ドラッグは 2 種類で、同時には起きない:
  //   タイルのドラッグ (つまみ)         → 上下左右 = そこへ移す / 中央 = 位置を交換
  //   worktree のドラッグ (左の一覧から) → 上下左右 = そこへ、その worktree の新しいタイル /
  //                                        中央 = 右隣へ
  const draggingId = useTileDnd((s) => s.draggingId);
  const dndStart = useTileDnd((s) => s.start);
  const dndEnd = useTileDnd((s) => s.end);
  const droppingWorktree = useWorkspaceDnd((s) => s.dragging);
  const worktreeDropEnd = useWorkspaceDnd((s) => s.end);
  const [dropZone, setDropZone] = useState<TileDropZone | null>(null);
  const isDragSource = draggingId === leaf.id;
  // タイルのドラッグは自分自身へは落とせない。worktree のドラッグは、同じ worktree の
  // タイルの上にも落とせる (同じ worktree のタイルをもう 1 枚作る)
  const isDropTarget = (draggingId !== null && !isDragSource) || droppingWorktree !== null;

  const onHeaderDragStart = (e: React.DragEvent) => {
    const el = e.target as HTMLElement;
    // グリップ以外の対話要素 (ボタン・タブ等) からのドラッグは無効にして
    // クリック操作を優先する。ヘッダーの空き領域とグリップだけがハンドル。
    if (
      !el.closest('.tile-drag-handle') &&
      el.closest('button, input, .editor-tab, [data-slot]')
    ) {
      e.preventDefault();
      return;
    }
    // dragover 中は getData が読めない (protected mode) ため値は使わないが、
    // Firefox はデータ 0 個だとドラッグ自体を開始しない
    e.dataTransfer.setData('text/plain', leaf.id);
    e.dataTransfer.effectAllowed = 'move';
    dndStart(leaf.id);
  };

  const zoneFromEvent = (e: React.DragEvent): TileDropZone =>
    zoneFromPoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
  // A DOM move (host re-append after a split/close elsewhere) drops focus;
  // give it back to the focused terminal. Mount-only: focus changes from
  // clicks are handled by the browser itself.
  // preventScroll: this runs right after a geometry change, when xterm's input
  // textarea can still sit at its position for the OLD width — a plain focus()
  // makes the browser scroll the terminal sideways to reveal it (XTermView has
  // the measured details next to its own focus call).
  // 入力欄があるときだけ (無いタイルへは移さない — ここは「落ちたフォーカスを返す」処理で、
  // ほかの場所にあるフォーカスを奪いにいくものではない)
  useEffect(() => {
    if (focused && !minimized) typingTarget(host)?.focus({ preventScroll: true });
  }, []);

  // このタイルで最後に打鍵を受けていた入力欄を覚えておく (focusInto が返す先)。
  // タイルにはビューのほかに右 / 下のペインもあり、入力欄が複数あるのがふつう
  useEffect(() => {
    const remember = (e: FocusEvent) => {
      const el = e.target;
      if (el instanceof HTMLElement && TYPING_TARGETS.some((selector) => el.matches(selector))) {
        lastTypedIn.set(host, el);
      }
    };
    host.addEventListener('focusin', remember);
    return () => host.removeEventListener('focusin', remember);
  }, [host]);

  // 左の一覧・通知・コマンドパレット・ワークスペースのタブからこのタイルへ移ってきたとき、
  // キーボードの入力先もここへ移す (workspacesStore の focusRequest)。タイルの中を直接
  // クリックしたときは要求が来ない — ブラウザーが押した要素へ移す。
  const focusRequest = useWorkspaces((s) => s.focusRequest);
  const answeredRef = useRef(focusRequest);
  useEffect(() => {
    if (answeredRef.current === focusRequest) return;
    answeredRef.current = focusRequest;
    if (focused && !minimized) focusInto(host);
  }, [focusRequest, focused, minimized, host]);

  // Adopt the host node. Must be idempotent: appendChild detaches and
  // re-inserts even under the same parent, which silently drops focus and
  // selection — guard so re-renders (e.g. the 3s status poll) are no-ops.
  const adoptHost = useCallback(
    (el: HTMLDivElement | null) => {
      if (el && host.parentElement !== el) el.appendChild(host);
    },
    [host],
  );

  const close = async () => {
    // FilesTab marks unsaved tabs with .editor-tab-dirty — closing the tile
    // would silently discard those drafts.
    if (host.querySelector('.editor-tab-dirty')) {
      const ok = await confirmDialog({
        title: t('tile.closeTitle'),
        message: t('tile.closeUnsavedMessage'),
        confirmLabel: t('common.close'),
        severity: 'danger',
      });
      if (!ok) return;
    }
    void actions.close(leaf.id);
  };

  const termStatus = aggregateStatus(leaf, sessions);
  // アクティビティバーのセッション数は kind で振り分ける (term = pty / chat = sdk)
  const ptyCount = leaf.sessions.filter((id) => sessionKind(id) !== 'sdk').length;
  const chatCount = leaf.sessions.length - ptyCount;
  const current = VIEWS.find((v) => v.view === leaf.view) ?? VIEWS[0];
  const CurrentIcon = current.Icon;

  // 見出し: repo / ブランチ。一覧に見つからない worktree は、パスの末尾を名前の代わりにする
  const repoName = repo?.name ?? null;
  const branchName =
    repo && worktree
      ? repo.gitMode === 'none'
        ? t('common.noGit')
        : (worktree.branch ?? t('common.detached', { head: worktree.head }))
      : (leaf.root.split(/[\\/]/).filter(Boolean).pop() ?? leaf.root);
  const ownerLabel = repoName ? `${repoName} / ${branchName}` : branchName;

  return (
    <section
      className={`tile-pane ${focused ? 'focused' : ''} ${isDragSource ? 'dragging' : ''} ${
        minimized ? 'minimized' : ''
      }`}
      // mousedown ではなく pointerdown: メニューのボタンは pointerdown を止めるので
      // mousedown が出ない (TileWorkspace の同じリスナーの注記を参照)。
      // focus も拾う: Tab キーでヘッダーやアイコン列のボタンへ移ったときも、このタイルを
      // フォーカス中にする (中身の側は TileWorkspace が拾う。ここへは届かない — 中身は
      // ポータルで描いていて、React のイベントはこの要素を通らない)。拾わないと、
      // キーボードはこのタイルにあるのに、コマンドパレットのコマンドが前のタイルに効く
      onPointerDownCapture={() => actions.focusLeaf(leaf.id)}
      onFocusCapture={() => actions.focusLeaf(leaf.id)}
    >
      <header
        className="tile-header"
        draggable
        onDragStart={onHeaderDragStart}
        onDragEnd={dndEnd}
      >
        {minimized ? (
          <>
            <span className="tile-drag-handle" title={t('tile.dragHint')}>
              <GripVertical />
            </span>
            <button
              className="icon-btn tile-restore"
              title={`${ownerLabel} — ${t(current.labelKey)} — ${t('tile.restoreTooltip')}`}
              onClick={() => actions.minimize(leaf.id)}
            >
              <CurrentIcon />
            </button>
            {termStatus && <StatusBadge status={termStatus} dot />}
          </>
        ) : (
          <>
          {/* 先頭ゾーン: どの worktree のタイルか + (files ビュー時) ツリー列ヘッダーのポータル先。
              かつては --files-tree-w でツリー列幅に揃えていたが、ツリー列は
              react-resizable-panels でユーザーが動かせるようになったため固定幅は廃止した
              (ヘッダーは内容ぶんの幅で流れる) */}
          <div className="tile-header-lead">
            <span className="tile-drag-handle" title={t('tile.dragHint')}>
              <GripVertical />
            </span>
            <span className="tile-owner" title={leaf.root}>
              {repoName && <span className="tile-owner-repo">{repoName}</span>}
              {repoName && <span className="tile-owner-sep">/</span>}
              <span className="tile-owner-branch">{branchName}</span>
            </span>
            {/* セッションタブはどのビューでもグループごとに 1 段下がっている (バーには
                使用量表示が入る) ので、集約カウント / ステータスドットは常にここへ出す */}
            {leaf.sessions.length > 0 && (
              <span className="tile-tab-count">{leaf.sessions.length}</span>
            )}
            {termStatus && <StatusBadge status={termStatus} dot />}
            <span
              className="tile-bar-slot tile-bar-slot-lead"
              ref={(el) => {
                if (!el) return;
                const key = leaf.id + LEAD_SLOT_SUFFIX;
                setSlot(key, el);
                return () => clearSlot(key, el);
              }}
            />
          </div>
          {/* メインゾーン: パネル側 (FilesTab 等) が createPortal でヘッダー UI を
              差し込むスロット。TilePane は remount 自由なため、登録はストア経由 */}
          <span
            className="tile-bar-slot"
            ref={(el) => {
              if (!el) return;
              setSlot(leaf.id, el);
              return () => clearSlot(leaf.id, el);
            }}
          />
          <span className="tile-actions">
            {/* このタイルの右ペイン / 下ペインの開閉。パネルを切り替えても表示しておきたい
                エージェントやターミナルを固定する場所 */}
            {PANE_TOGGLES.map(({ side, icon, openKey, closeKey }) => {
              const open = leaf.panes[side].open;
              const count = paneCounts[side];
              const label = t(open ? closeKey : openKey);
              return (
                <button
                  key={side}
                  className={`icon-btn pane-toggle ${open ? 'active' : ''}`}
                  title={count > 0 ? `${label} — ${t('pane.tabCount', { n: count })}` : label}
                  aria-pressed={open}
                  onClick={() => actions.togglePane(leaf.id, side)}
                >
                  <span className={`codicon codicon-${icon}${open ? '' : '-off'}`} />
                  {/* 閉じているあいだも中身は生きている。何枚あるかを見せておく */}
                  {!open && count > 0 && <span className="pane-toggle-count">{count}</span>}
                </button>
              );
            })}
            <span className="tile-actions-sep" />
            <button
              className="icon-btn tile-split-btn"
              title={t('tile.splitRightTooltip')}
              onClick={() => actions.split(leaf.id, 'row')}
            >
              <span className="codicon codicon-split-horizontal" />
            </button>
            <button
              className="icon-btn tile-split-btn"
              title={t('tile.splitDownTooltip')}
              onClick={() => actions.split(leaf.id, 'column')}
            >
              <span className="codicon codicon-split-vertical" />
            </button>
            <button
              className="icon-btn"
              title={t('tile.minimizeTooltip')}
              onClick={() => actions.minimize(leaf.id)}
            >
              <span className="codicon codicon-chrome-minimize" />
            </button>
            <button
              className="icon-btn"
              title={maximized ? t('tile.restoreTooltip') : t('tile.maximizeTooltip')}
              onClick={() => actions.toggleMaximize(leaf.id)}
            >
              <span className={`codicon ${maximized ? 'codicon-screen-normal' : 'codicon-screen-full'}`} />
            </button>
            <button className="icon-btn" title={t('tile.closeTitle')} onClick={() => void close()}>
              <span className="codicon codicon-close" />
            </button>
          </span>
          </>
        )}
      </header>
      {/* VS Code のアクティビティバー風のビュー切替 (縦並び)。最小化時はバーごと隠す */}
      <div className="tile-main" hidden={minimized}>
        <nav className="tile-activity-bar">
          {VIEWS.map(({ view, labelKey, Icon }) => {
            const count = view === 'term' ? ptyCount : view === 'chat' ? chatCount : 0;
            return (
              <button
                key={view}
                className={`tile-activity-btn ${leaf.view === view ? 'active' : ''}`}
                title={t(labelKey)}
                aria-pressed={leaf.view === view}
                onClick={() => actions.setView(leaf.id, view)}
              >
                <Icon />
                {count > 0 && <span className="tile-activity-badge">{count}</span>}
              </button>
            );
          })}
        </nav>
        <div className="tile-body" ref={adoptHost} />
      </div>
      {/* ドロップ先オーバーレイ: ドラッグ中のみタイル全面を覆い、5 ゾーンのインジケーターを出す。
          全面で dragover を受けるので xterm/Monaco がイベントを奪うことはない */}
      {isDropTarget && (
        <div
          className="tile-drop-overlay"
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const z = zoneFromEvent(e);
            setDropZone((prev) => (prev === z ? prev : z));
          }}
          onDragLeave={() => setDropZone(null)}
          onDrop={(e) => {
            e.preventDefault();
            const zone = dropZone ?? zoneFromEvent(e);
            setDropZone(null);
            if (droppingWorktree) {
              worktreeDropEnd();
              actions.dropWorktree(droppingWorktree, leaf.id, zone);
            } else {
              const src = draggingId;
              dndEnd();
              if (src) actions.move(src, leaf.id, zone);
            }
          }}
        >
          {dropZone && <div className={`tile-drop-indicator zone-${dropZone}`} />}
        </div>
      )}
      {dialog}
    </section>
  );
}
