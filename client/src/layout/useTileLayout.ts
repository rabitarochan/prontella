import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import type { TerminalSession } from '../types';
import { pruneEditorState, TILE_LAYOUT_STORAGE_PREFIX } from '../editorState';
import { reportTileCount } from '../metrics/core';
import { pruneSessionGroupsState } from './sessionGroupsState';
import {
  adoptSessions,
  appendSession,
  createDefaultLayout,
  equalize as equalizeTree,
  findLeaf,
  isMaximized,
  leaves,
  makeLeaf,
  maximizeLeaf,
  moveLeaf,
  moveSessionTo,
  normalize,
  paneIds,
  paneSessionIds,
  pruneSessions,
  removeLeaf,
  removePaneSession,
  removeSession,
  restoreAll,
  sanitize,
  setPaneOpen as setPaneOpenIn,
  setPaneSize,
  setSizes,
  splitLeaf,
  swapLeaves,
  toggleMinimize,
  updateLeaf,
  type PaneSide,
  type SessionOwner,
  type TileView,
  type TileNode,
  type WorktreeLayout,
} from './tileTree';

/** タイル DnD のドロップ先ゾーン。上下左右 = その方向へ分割挿入、center = 位置交換。 */
export type TileDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';

function loadLayout(worktreePath: string): WorktreeLayout {
  const key = TILE_LAYOUT_STORAGE_PREFIX + worktreePath;
  let layout: WorktreeLayout | null = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) layout = sanitize(JSON.parse(raw));
  } catch {
    // broken JSON / storage unavailable — fall through to the default
  }
  layout ??= createDefaultLayout();
  // 読んだ結果をすぐ書き戻す。ペイン導入前のデータ (と、保存データが無いとき) は
  // ここで各タイルのペインの id が新しく振られる。確定させておかないと、同じ worktree を
  // 別のブラウザータブでも開いたときに読むたび別の id になり、片方のペインの保存データ
  // (ファイルタブ・グループ分割) をもう片方が「存在しない id」として刈ってしまう。
  try {
    localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // storage full / unavailable — the save effect will retry
  }
  return layout;
}

export interface TileActions {
  layout: WorktreeLayout;
  focusedLeafId: string | null;
  focusLeaf: (leafId: string) => void;
  /** Split a leaf; the new tile starts as an empty terminal view. */
  split: (leafId: string, dir: 'row' | 'column') => void;
  /** Close a tile. Kills its live terminal sessions (with confirm). */
  close: (leafId: string) => Promise<void>;
  /** Switch which view (files / git / term) a tile shows. */
  setView: (leafId: string, view: TileView) => void;
  /** Activate a terminal tab within a tile. */
  setActiveSession: (leafId: string, sessionId: string) => void;
  /** Close a terminal tab: kills the session if alive, then removes the tab. */
  closeSessionTab: (leafId: string, sessionId: string) => Promise<void>;
  /**
   * Create a terminal session as a new tab. Target: explicit leaf, else the
   * focused leaf, else the first term-view leaf. Switches the tile to the
   * terminal view and activates the new tab.
   */
  openTerminal: (run?: string, leafId?: string, view?: 'term' | 'cli') => Promise<void>;
  /**
   * Create a chat (Agent SDK) session as a new tab. Target: explicit leaf,
   * else the focused leaf, else the first chat-view leaf. Switches the tile
   * to the chat view and activates the new tab. resume に保存済みセッションの
   * deckId を渡すと再開になる。
   */
  openChat: (leafId?: string, resume?: string) => Promise<void>;
  /**
   * DnD でのレイアウト再構成: src タイルを target の上下左右へ分割挿入、
   * または center で位置交換。中身は leaf.id 追従の Portal なので remount しない。
   */
  move: (srcId: string, targetId: string, zone: TileDropZone) => void;
  /** Persist pane sizes after a drag. */
  applySizes: (splitId: string, sizes: number[]) => void;
  /** Fold/unfold one tile down to its header (no-op when it is the last open one). */
  minimize: (leafId: string) => void;
  /** Fold every other tile / restore them all. */
  toggleMaximize: (leafId: string) => void;
  /** Give every split an equal share and unfold everything. */
  equalize: () => void;
  /** Back to the default layout (escape hatch for broken layouts). */
  reset: () => void;

  // ---- タイルの右ペイン / 下ペイン (状態は leaf.panes) ----

  /** ペインを開く / 閉じる。閉じても中身は生かしたまま隠すだけ (セッションは殺さない)。 */
  setPaneOpen: (leafId: string, side: PaneSide, open: boolean) => void;
  togglePane: (leafId: string, side: PaneSide) => void;
  /** ペインの幅 (right) / 高さ (bottom) を px で保存する。 */
  resizePane: (leafId: string, side: PaneSide, size: number) => void;
  /**
   * セッションタブの持ち主を移す (タブのドラッグ)。タイルの本体 ⇔ ペイン、タイル ⇔ タイル、
   * ペイン ⇔ ペインのどれも同じ操作。`cli` はペインへ移すときの見せ方 (CLI チャット画面)。
   */
  moveSession: (sessionId: string, target: SessionOwner, opts?: { cli?: boolean }) => void;
  /** ペインのセッションタブを閉じる: 生きていれば殺してから所有から外す。 */
  closePaneSession: (leafId: string, side: PaneSide, sessionId: string) => Promise<void>;
  /** ペインに新しいターミナルを作る (ペインが閉じていれば開く)。 */
  openTerminalInPane: (leafId: string, side: PaneSide, run?: string) => Promise<void>;
  /** ペインに新しいエージェント (SDK チャット) を作る。resume で保存済みセッションを再開。 */
  openChatInPane: (leafId: string, side: PaneSide, resume?: string) => Promise<void>;
}

export function useTileLayout(
  worktreePath: string,
  sessions: TerminalSession[] | null,
  createSession: (run?: string, place?: (s: TerminalSession) => void) => Promise<TerminalSession>,
  killSession: (id: string) => Promise<void>,
  createAgentSession: (
    place?: (s: TerminalSession) => void,
    resume?: string,
  ) => Promise<TerminalSession>,
): TileActions {
  const t = useT();
  const [layout, setLayout] = useState<WorktreeLayout>(() => loadLayout(worktreePath));
  const [focusedLeafId, setFocusedLeafId] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(TILE_LAYOUT_STORAGE_PREFIX + worktreePath, JSON.stringify(layout));
    } catch {
      // storage full / unavailable — layout just won't persist
    }
    // タイル閉鎖やレイアウト初期化(reset)で消えた leaf の editorState /
    // セッショングループ状態のスライスを回収する
    const liveLeafIds = layout.root ? leaves(layout.root).map((l) => l.id) : [];
    reportTileCount(liveLeafIds.length);
    // ペインも leaf と同じ id 空間でスライスを持つ (ファイルタブ / グループ分割)。
    const liveIds = [...liveLeafIds, ...paneIds(layout)];
    pruneEditorState(worktreePath, liveIds);
    pruneSessionGroupsState(worktreePath, liveIds);
  }, [worktreePath, layout]);

  // Handlers read the latest tree through a ref so rapid successive actions
  // never operate on a stale closure.
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const focusedRef = useRef(focusedLeafId);
  focusedRef.current = focusedLeafId;

  const update = useCallback((root: TileNode | null) => {
    setLayout((prev) => ({ ...prev, root: normalize(root) }));
  }, []);

  // Reconcile sessions into the tree:
  // - once per page load, drop persisted session ids that are no longer alive
  //   (sessions that die later keep their tab so the last output stays visible)
  // - adopt sessions no leaf owns yet (created from another browser tab etc.)
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const prunedRef = useRef(false);
  useEffect(() => {
    if (!sessions) return;
    const ids = sessions.map((s) => s.id);
    setLayout((prev) => {
      const pruned = prunedRef.current ? prev : pruneSessions(prev, ids);
      prunedRef.current = true;
      return adoptSessions(pruned, sessions, focusedRef.current);
    });
  }, [sessions]);

  const focusLeaf = useCallback((leafId: string) => setFocusedLeafId(leafId), []);

  const split = useCallback(
    (leafId: string, dir: 'row' | 'column') => {
      const root = layoutRef.current.root;
      if (!root) return;
      const result = splitLeaf(root, leafId, dir, 'term');
      update(result.root);
      setFocusedLeafId(result.newLeafId);
    },
    [update],
  );

  const close = useCallback(
    async (leafId: string) => {
      const root = layoutRef.current.root;
      if (!root) return;
      const target = findLeaf(root, leafId);
      if (!target) return;
      // ペインはタイルの一部。タイルを閉じれば、ペインに置いたセッションも一緒に終わる
      const alive = [...target.sessions, ...paneSessionIds(target)].filter((id) =>
        sessionsRef.current?.some((s) => s.id === id),
      );
      if (alive.length > 0) {
        if (!confirm(t('tile.closeSessionsConfirm', { n: alive.length }))) return;
        for (const id of alive) await killSession(id);
      }
      update(removeLeaf(layoutRef.current.root ?? root, leafId));
    },
    [killSession, t, update],
  );

  const setView = useCallback(
    (leafId: string, view: TileView) => {
      const root = layoutRef.current.root;
      if (!root) return;
      update(updateLeaf(root, leafId, (leaf) => (leaf.view === view ? leaf : { ...leaf, view })));
      setFocusedLeafId(leafId);
    },
    [update],
  );

  const setActiveSession = useCallback(
    (leafId: string, sessionId: string) => {
      const root = layoutRef.current.root;
      if (!root) return;
      update(
        updateLeaf(root, leafId, (leaf) =>
          leaf.activeSession === sessionId ? leaf : { ...leaf, activeSession: sessionId },
        ),
      );
    },
    [update],
  );

  const closeSessionTab = useCallback(
    async (leafId: string, sessionId: string) => {
      if (sessionsRef.current?.some((s) => s.id === sessionId)) {
        await killSession(sessionId);
      }
      const root = layoutRef.current.root;
      if (root) update(removeSession(root, leafId, sessionId));
    },
    [killSession, update],
  );

  const openTerminal = useCallback(
    async (run?: string, leafId?: string, view: 'term' | 'cli' = 'term') => {
      // Reserve the target leaf first so the terminal lands where the user expects.
      let root = layoutRef.current.root;
      let targetId: string;
      if (!root) {
        const leaf = makeLeaf(view);
        update(leaf);
        targetId = leaf.id;
      } else {
        const all = leaves(root);
        const target =
          all.find((l) => l.id === leafId) ??
          all.find((l) => l.id === focusedRef.current) ??
          all.find((l) => l.view === 'term') ??
          all[0];
        targetId = target.id;
        update(updateLeaf(root, targetId, (leaf) => ({ ...leaf, view })));
      }
      setFocusedLeafId(targetId);
      await createSession(run, (session) => {
        // Claim the session before the reload publishes it — otherwise the
        // adoption rule could place it in another leaf.
        const current = layoutRef.current.root;
        if (current) update(appendSession(current, targetId, session.id));
      });
    },
    [createSession, update],
  );

  const openChat = useCallback(
    async (leafId?: string, resume?: string) => {
      // Reserve the target leaf first so the chat lands where the user expects.
      let root = layoutRef.current.root;
      let targetId: string;
      if (!root) {
        const leaf = makeLeaf('chat');
        update(leaf);
        targetId = leaf.id;
      } else {
        const all = leaves(root);
        const target =
          all.find((l) => l.id === leafId) ??
          all.find((l) => l.id === focusedRef.current) ??
          all.find((l) => l.view === 'chat') ??
          all[0];
        targetId = target.id;
        update(updateLeaf(root, targetId, (leaf) => ({ ...leaf, view: 'chat' })));
      }
      setFocusedLeafId(targetId);
      await createAgentSession((session) => {
        // Claim the session before the reload publishes it — otherwise the
        // adoption rule could place it in another leaf.
        const current = layoutRef.current.root;
        if (current) update(appendSession(current, targetId, session.id));
      }, resume);
    },
    [createAgentSession, update],
  );

  const move = useCallback(
    (srcId: string, targetId: string, zone: TileDropZone) => {
      const root = layoutRef.current.root;
      if (!root || srcId === targetId) return;
      // 自分の木に無いタイルは動かせない (落とし先は同じ worktree に限ってあるが、
      // ここでも確かめる — 通すとフォーカスが存在しないタイルを指す)
      if (!findLeaf(root, srcId) || !findLeaf(root, targetId)) return;
      if (zone === 'center') {
        update(swapLeaves(root, srcId, targetId));
      } else {
        const dir = zone === 'left' || zone === 'right' ? 'row' : 'column';
        const before = zone === 'left' || zone === 'top';
        update(moveLeaf(root, srcId, targetId, dir, before));
      }
      setFocusedLeafId(srcId);
    },
    [update],
  );

  const applySizes = useCallback((splitId: string, sizes: number[]) => {
    const root = layoutRef.current.root;
    if (!root) return;
    setLayout((prev) => ({ ...prev, root: prev.root ? setSizes(prev.root, splitId, sizes) : null }));
  }, []);

  const minimize = useCallback(
    (leafId: string) => {
      const root = layoutRef.current.root;
      if (root) update(toggleMinimize(root, leafId));
    },
    [update],
  );

  const toggleMaximize = useCallback(
    (leafId: string) => {
      const root = layoutRef.current.root;
      if (!root) return;
      update(isMaximized(root, leafId) ? restoreAll(root) : maximizeLeaf(root, leafId));
      setFocusedLeafId(leafId);
    },
    [update],
  );

  const equalize = useCallback(() => {
    const root = layoutRef.current.root;
    if (root) update(equalizeTree(root));
  }, [update]);

  const reset = useCallback(() => {
    // Re-adopt live sessions immediately so terminals reappear without
    // waiting for the next poll tick.
    //
    // タイルを作り直すので、ペインも一緒に作り直される (ペインはタイルの一部)。
    // ペインに置いていたセッションは、下の養子縁組でタイルの本体へ戻る。
    setLayout(() => adoptSessions(createDefaultLayout(), sessionsRef.current ?? [], null));
    setFocusedLeafId(null);
  }, []);

  // ---- タイルの右ペイン / 下ペイン ----
  // どれも「直前の状態 → 次の状態」の純関数を setLayout へ渡す。layoutRef 経由で
  // 計算した root を書き戻す形 (update) だと、まだ描画に届いていない直前の更新
  // (養子縁組など) を古い木で上書きしうる。ペインへの新規作成はその順序を選べない。

  const setPaneOpen = useCallback((leafId: string, side: PaneSide, open: boolean) => {
    setLayout((prev) => setPaneOpenIn(prev, leafId, side, open));
  }, []);

  const togglePane = useCallback((leafId: string, side: PaneSide) => {
    setLayout((prev) => {
      const leaf = findLeaf(prev.root, leafId);
      return leaf ? setPaneOpenIn(prev, leafId, side, !leaf.panes[side].open) : prev;
    });
  }, []);

  const resizePane = useCallback((leafId: string, side: PaneSide, size: number) => {
    setLayout((prev) => setPaneSize(prev, leafId, side, size));
  }, []);

  const moveSession = useCallback(
    (sessionId: string, target: SessionOwner, opts?: { cli?: boolean }) => {
      setLayout((prev) => moveSessionTo(prev, sessionId, target, opts));
      setFocusedLeafId(target.leafId);
    },
    [],
  );

  const closePaneSession = useCallback(
    async (leafId: string, side: PaneSide, sessionId: string) => {
      if (sessionsRef.current?.some((s) => s.id === sessionId)) {
        await killSession(sessionId);
      }
      setLayout((prev) => removePaneSession(prev, leafId, side, sessionId));
    },
    [killSession],
  );

  // ペインに新規作成するときは、所有を「足す」のではなく「移す」(moveSessionTo)。
  // サーバーは作成の応答より先に一覧の更新 (/ws/events) を配るので、ここへ来た時点で
  // 養子縁組 (adoptSessions) が既にタイルの本体へ入れていることがある。本体に作る
  // openTerminal は先にフォーカスを行き先へ移して養子縁組先と一致させているが、
  // ペインは養子縁組の行き先にならないので同じ手が使えない。
  const openTerminalInPane = useCallback(
    async (leafId: string, side: PaneSide, run?: string) => {
      setLayout((prev) => setPaneOpenIn(prev, leafId, side, true));
      await createSession(run, (session) => {
        setLayout((prev) => moveSessionTo(prev, session.id, { leafId, pane: side }));
      });
    },
    [createSession],
  );

  const openChatInPane = useCallback(
    async (leafId: string, side: PaneSide, resume?: string) => {
      setLayout((prev) => setPaneOpenIn(prev, leafId, side, true));
      await createAgentSession((session) => {
        setLayout((prev) => moveSessionTo(prev, session.id, { leafId, pane: side }));
      }, resume);
    },
    [createAgentSession],
  );

  return {
    layout,
    focusedLeafId,
    focusLeaf,
    split,
    close,
    setView,
    setActiveSession,
    closeSessionTab,
    openTerminal,
    openChat,
    move,
    applySizes,
    minimize,
    toggleMaximize,
    equalize,
    reset,
    setPaneOpen,
    togglePane,
    resizePane,
    moveSession,
    closePaneSession,
    openTerminalInPane,
    openChatInPane,
  };
}
