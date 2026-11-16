// Tile layout tree: pure data + pure operations, no React.
// A layout is a tree of splits (row = side by side, column = stacked).
// v2: every leaf is a tabbed workspace — the view (files / git / term / chat)
// is switched INSIDE the tile, and terminal sessions belong to a leaf as tabs.
//
// The payload-independent structure ops (insert-beside / remove-with-collapse /
// normalize / sizes) live in splitTree.ts, shared with the editor-group tree
// inside a files panel. Everything session/view specific stays here.

import {
  equalSizes,
  equalizeSizesOf,
  findLeafOf,
  insertBesideLeaf,
  leavesOf,
  newId,
  normalizeOf,
  removeLeafOf,
  renormalized,
  setSizesOf,
  updateLeafOf,
} from './splitTree';

export { newId } from './splitTree';

export type TileView = 'files' | 'git' | 'term' | 'chat' | 'cli' | 'debug';

export interface LeafNode {
  type: 'leaf';
  id: string;
  view: TileView;
  /** owned terminal session ids, in tab order */
  sessions: string[];
  activeSession: string | null;
  /** 畳まれている (ヘッダー / 縦レールだけ表示)。最大化は「自分以外が全部 minimized」で導出する */
  minimized?: boolean;
}

export interface SplitNode {
  type: 'split';
  id: string;
  dir: 'row' | 'column';
  /** percentages, same length as children */
  sizes: number[];
  /** invariant after normalize: length >= 2 */
  children: TileNode[];
}

export type TileNode = LeafNode | SplitNode;

/**
 * 右ペイン / 下ペイン。タイルグリッドの外側に付く、開閉できる置き場で、
 * **タイルのビューを切り替えても表示しっぱなしにしたいタブ**をここへ移す。
 * タイルと違いビューを持たず、種類の混ざったタブ (ターミナル / エージェント /
 * CLI チャット / ファイル) を 1 つのタブ列に並べる。
 *
 * ここが持つのは**セッションの所有**だけ (leaf.sessions と同じ役割)。タブの並び・
 * 分割はペインのグループツリー (sessionGroupsState のスロット)、ファイルタブは
 * ペインのファイル状態 (editorState のスライス) が持つ — どちらも `id` がキー。
 */
export type PaneSide = 'right' | 'bottom';

export const PANE_SIDES: readonly PaneSide[] = ['right', 'bottom'];

export interface PaneState {
  /**
   * leaf.id と同じ空間の id。Monaco のモデル URI・タブ転送レジストリー・永続化
   * スロットのキーになる。固定文字列にしないのは、複数の worktree を同時に開いたとき
   * (将来) にこれらのキーが worktree 間で衝突しないようにするため。
   */
  id: string;
  /** 開いているか。閉じても中身 (PTY・会話・未保存の編集) は生かしたまま隠すだけ。 */
  open: boolean;
  /** 開いているときの幅 (right) / 高さ (bottom)。px。 */
  size: number;
  /** 所有するセッション id。 */
  sessions: string[];
  /** sessions のうち、CLI チャット画面で見せる PTY の id (それ以外の PTY は TUI で見せる)。 */
  cliViews: string[];
}

export type Panes = Record<PaneSide, PaneState>;

export const PANE_DEFAULT_SIZE: Record<PaneSide, number> = { right: 420, bottom: 280 };
export const PANE_MIN_SIZE = 160;
/** 保存値の上限。実際の上限は描画側がコンテナの実寸に合わせて決める。 */
export const PANE_MAX_SIZE = 4000;

export function makePane(side: PaneSide): PaneState {
  return { id: newId(), open: false, size: PANE_DEFAULT_SIZE[side], sessions: [], cliViews: [] };
}

export function defaultPanes(): Panes {
  return { right: makePane('right'), bottom: makePane('bottom') };
}

export interface WorktreeLayout {
  version: 2;
  root: TileNode | null;
  panes: Panes;
}

export function makeLeaf(view: TileView): LeafNode {
  return { type: 'leaf', id: newId(), view, sessions: [], activeSession: null };
}

/** Reproduces the classic look: files on top, terminal area below. */
export function createDefaultLayout(): WorktreeLayout {
  return {
    version: 2,
    root: {
      type: 'split',
      id: newId(),
      dir: 'column',
      sizes: [62, 38],
      children: [makeLeaf('files'), makeLeaf('term')],
    },
    panes: defaultPanes(),
  };
}

/** All leaves in stable tree order. */
export function leaves(node: TileNode | null): LeafNode[] {
  return leavesOf<LeafNode>(node);
}

export function findLeaf(node: TileNode | null, leafId: string): LeafNode | null {
  return findLeafOf<LeafNode>(node, leafId);
}

/**
 * Split `leafId` in direction `dir`, placing a new leaf after it. If the
 * leaf's parent already splits in `dir`, the new leaf is inserted as a
 * sibling (taking half of the target's share); otherwise the leaf is wrapped
 * into a new 50/50 split.
 */
export function splitLeaf(
  root: TileNode,
  leafId: string,
  dir: 'row' | 'column',
  view: TileView = 'term',
): { root: TileNode; newLeafId: string } {
  const newLeaf = makeLeaf(view);
  return { root: insertBesideLeaf<LeafNode>(root, leafId, dir, false, newLeaf), newLeafId: newLeaf.id };
}

/** Remove a leaf; collapses now-single-child splits. Returns null when empty. */
export function removeLeaf(root: TileNode, leafId: string): TileNode | null {
  return removeLeafOf<LeafNode>(root, leafId);
}

/**
 * Move leaf `srcId` next to leaf `targetId`: remove it from its current
 * position (collapsing its old parent like removeLeaf), then insert it
 * beside the target with splitLeaf's rules — extending a same-dir split
 * in place, otherwise wrapping the target into a new 50/50 split.
 * No-ops (returns root unchanged) when src === target, either id is
 * missing, or src is the only leaf.
 */
export function moveLeaf(
  root: TileNode,
  srcId: string,
  targetId: string,
  dir: 'row' | 'column',
  before: boolean,
): TileNode {
  if (srcId === targetId) return root;
  const src = findLeaf(root, srcId);
  if (!src || !findLeaf(root, targetId)) return root;
  const without = removeLeafOf<LeafNode>(root, srcId);
  if (!without) return root; // src was the only leaf — nothing to attach to
  return insertBesideLeaf<LeafNode>(without, targetId, dir, before, src);
}

/**
 * Swap the tree positions of two leaves. Content follows leaf.id (the portal
 * layer is keyed by it), so a swap re-parents both hosts without remounts.
 */
export function swapLeaves(root: TileNode, aId: string, bId: string): TileNode {
  if (aId === bId) return root;
  const a = findLeaf(root, aId);
  const b = findLeaf(root, bId);
  if (!a || !b) return root;
  const rec = (node: TileNode): TileNode => {
    if (node.type === 'leaf') {
      if (node.id === aId) return b;
      if (node.id === bId) return a;
      return node;
    }
    return { ...node, children: node.children.map(rec) };
  };
  return rec(root);
}

export function updateLeaf(
  root: TileNode,
  leafId: string,
  patch: (leaf: LeafNode) => LeafNode,
): TileNode {
  return updateLeafOf<LeafNode>(root, leafId, patch);
}

/** Append a session as the leaf's last tab and make it active. */
export function appendSession(root: TileNode, leafId: string, sessionId: string): TileNode {
  return updateLeaf(root, leafId, (leaf) =>
    leaf.sessions.includes(sessionId)
      ? { ...leaf, activeSession: sessionId }
      : { ...leaf, sessions: [...leaf.sessions, sessionId], activeSession: sessionId },
  );
}

/** Remove a session tab; the neighbor (right, else left) becomes active. */
export function removeSession(root: TileNode, leafId: string, sessionId: string): TileNode {
  return updateLeaf(root, leafId, (leaf) => {
    const idx = leaf.sessions.indexOf(sessionId);
    if (idx === -1) return leaf;
    const sessions = leaf.sessions.filter((s) => s !== sessionId);
    const activeSession =
      leaf.activeSession === sessionId
        ? (sessions[idx] ?? sessions[idx - 1] ?? null)
        : leaf.activeSession;
    return { ...leaf, sessions, activeSession };
  });
}

export function setSizes(root: TileNode, splitId: string, sizes: number[]): TileNode {
  return setSizesOf<LeafNode>(root, splitId, sizes);
}

/** Collapse single-child splits and merge same-direction nesting. */
export function normalize(node: TileNode | null): TileNode | null {
  return normalizeOf<LeafNode>(node);
}

/**
 * Attach sessions that no leaf owns yet as tabs of `preferLeafId` (else the
 * first term-view leaf, else the first leaf). Does NOT switch the target
 * leaf's view — adoption is a background event. Returns the same object when
 * nothing changed.
 *
 * kind ルーティング: chat (SDK) セッションは chat ビューの leaf にだけ
 * 養子縁組する (term タイルに xterm として現れないように)。受け皿の chat
 * leaf が無ければ据え置く — 作成元タブが place コールバックで明示的に引き取る。
 */
export function adoptSessions(
  layout: WorktreeLayout,
  sessions: { id: string; kind?: string }[],
  preferLeafId: string | null,
): WorktreeLayout {
  const all = leaves(layout.root);
  // ペインが所有するセッションも「置き場が決まっている」。数えないと、ペインへ移した
  // セッションを次のポーリングでタイルへ引き戻してしまう。
  const owned = new Set([
    ...all.flatMap((l) => l.sessions),
    ...PANE_SIDES.flatMap((side) => layout.panes[side].sessions),
  ]);
  const unplaced = sessions.filter((s) => !owned.has(s.id));
  if (unplaced.length === 0) return layout;

  let root = layout.root ?? makeLeaf('term');
  let changed = false;
  for (const session of unplaced) {
    const current = leaves(root);
    const prefer = current.find((l) => l.id === preferLeafId);
    const target =
      session.kind === 'sdk'
        ? ((prefer?.view === 'chat' ? prefer : undefined) ??
          current.find((l) => l.view === 'chat'))
        : (prefer ?? current.find((l) => l.view === 'term') ?? current[0]);
    if (!target) continue;
    changed = true;
    root = updateLeaf(root, target.id, (leaf) => ({
      ...leaf,
      sessions: [...leaf.sessions, session.id],
      activeSession: leaf.activeSession ?? session.id,
    }));
  }
  if (!changed) return layout;
  return { ...layout, root };
}

/**
 * Drop owned session ids that are not alive (used once per page load —
 * sessions that died while the page was open keep their tab so the last
 * output stays visible).
 */
export function pruneSessions(layout: WorktreeLayout, liveIds: string[]): WorktreeLayout {
  const live = new Set(liveIds);
  let changed = false;
  const rec = (node: TileNode): TileNode => {
    if (node.type === 'leaf') {
      const sessions = node.sessions.filter((s) => live.has(s));
      if (sessions.length === node.sessions.length) return node;
      changed = true;
      const activeSession =
        node.activeSession && sessions.includes(node.activeSession)
          ? node.activeSession
          : (sessions[sessions.length - 1] ?? null);
      return { ...node, sessions, activeSession };
    }
    return { ...node, children: node.children.map(rec) };
  };
  const root = layout.root ? rec(layout.root) : null;
  const panes = { ...layout.panes };
  for (const side of PANE_SIDES) {
    const pane = panes[side];
    const sessions = pane.sessions.filter((s) => live.has(s));
    if (sessions.length === pane.sessions.length) continue;
    changed = true;
    panes[side] = { ...pane, sessions, cliViews: pane.cliViews.filter((s) => live.has(s)) };
  }
  return changed ? { ...layout, root, panes } : layout;
}

// --- ペイン / セッションの所有 ---------------------------------------------

/** セッションの持ち主: タイル (leaf) かペイン。 */
export type SessionOwner = { leafId: string } | { pane: PaneSide };

/**
 * そのセッションを持っている場所を全部返す。不変条件では 1 つ以下だが、破れた状態
 * (2 つ以上) からも moveSessionTo が立て直せるよう、最初の 1 つで止めない。
 */
export function ownersOfSession(layout: WorktreeLayout, sessionId: string): SessionOwner[] {
  return [
    ...leaves(layout.root)
      .filter((l) => l.sessions.includes(sessionId))
      .map((l): SessionOwner => ({ leafId: l.id })),
    ...PANE_SIDES.filter((s) => layout.panes[s].sessions.includes(sessionId)).map(
      (s): SessionOwner => ({ pane: s }),
    ),
  ];
}

export function ownerOfSession(layout: WorktreeLayout, sessionId: string): SessionOwner | null {
  return ownersOfSession(layout, sessionId)[0] ?? null;
}

function sameOwner(a: SessionOwner, b: SessionOwner): boolean {
  if ('leafId' in a) return 'leafId' in b && a.leafId === b.leafId;
  return 'pane' in b && a.pane === b.pane;
}

function updatePane(
  layout: WorktreeLayout,
  side: PaneSide,
  patch: (pane: PaneState) => PaneState,
): WorktreeLayout {
  const next = patch(layout.panes[side]);
  return next === layout.panes[side] ? layout : { ...layout, panes: { ...layout.panes, [side]: next } };
}

/** ペインの所有にセッションを足す。`cli` = CLI チャット画面で見せる PTY。 */
export function appendPaneSession(
  layout: WorktreeLayout,
  side: PaneSide,
  sessionId: string,
  cli = false,
): WorktreeLayout {
  return updatePane(layout, side, (pane) => {
    const has = pane.sessions.includes(sessionId);
    const hasCli = pane.cliViews.includes(sessionId);
    if (has && hasCli === cli) return pane;
    return {
      ...pane,
      sessions: has ? pane.sessions : [...pane.sessions, sessionId],
      cliViews: cli
        ? hasCli
          ? pane.cliViews
          : [...pane.cliViews, sessionId]
        : pane.cliViews.filter((s) => s !== sessionId),
    };
  });
}

export function removePaneSession(layout: WorktreeLayout, side: PaneSide, sessionId: string): WorktreeLayout {
  return updatePane(layout, side, (pane) =>
    pane.sessions.includes(sessionId)
      ? {
          ...pane,
          sessions: pane.sessions.filter((s) => s !== sessionId),
          cliViews: pane.cliViews.filter((s) => s !== sessionId),
        }
      : pane,
  );
}

/**
 * セッションの所有を `target` へ移す (タブのドラッグ、ペインでの新規作成)。**ほかの
 * 持ち主からは全部外れる** — 1 セッションの持ち主は常に 1 つ。持ち主がいない
 * セッションはそのまま `target` に入る。
 *
 * 「足す」ではなく「移す」にしてあるのは、新規作成のときも順序を選べないため:
 * サーバーは作成の応答より先に一覧の更新を配るので、作った側が所有を主張するより前に
 * adoptSessions がタイルへ入れていることがある。足すだけだと、そのセッションを
 * タイルとペインが同時に持ってしまう。
 *
 * 何も変わらないとき (既に target だけが持っている / 行き先の leaf が無い) は同じ参照を返す。
 * `cli` はペインへ移すときだけ意味を持つ (タイルではビューが見せ方を決める)。
 */
export function moveSessionTo(
  layout: WorktreeLayout,
  sessionId: string,
  target: SessionOwner,
  opts: { cli?: boolean } = {},
): WorktreeLayout {
  if ('leafId' in target && !findLeaf(layout.root, target.leafId)) return layout;
  const owners = ownersOfSession(layout, sessionId);
  if (owners.length === 1 && sameOwner(owners[0], target)) return layout;

  let out = layout;
  for (const from of owners) {
    if (sameOwner(from, target)) continue;
    if ('leafId' in from) {
      if (out.root) out = { ...out, root: removeSession(out.root, from.leafId, sessionId) };
    } else {
      out = removePaneSession(out, from.pane, sessionId);
    }
  }
  if ('leafId' in target) {
    return out.root ? { ...out, root: appendSession(out.root, target.leafId, sessionId) } : out;
  }
  return appendPaneSession(out, target.pane, sessionId, opts.cli ?? false);
}

export function setPaneOpen(layout: WorktreeLayout, side: PaneSide, open: boolean): WorktreeLayout {
  return updatePane(layout, side, (pane) => (pane.open === open ? pane : { ...pane, open }));
}

export function clampPaneSize(size: number): number {
  if (!Number.isFinite(size)) return PANE_MIN_SIZE;
  return Math.min(PANE_MAX_SIZE, Math.max(PANE_MIN_SIZE, Math.round(size)));
}

export function setPaneSize(layout: WorktreeLayout, side: PaneSide, size: number): WorktreeLayout {
  const next = clampPaneSize(size);
  return updatePane(layout, side, (pane) => (pane.size === next ? pane : { ...pane, size: next }));
}

/** ペインの id (leaf id と同じ空間。永続化スライスの生存判定に使う)。 */
export function paneIds(layout: WorktreeLayout): string[] {
  return PANE_SIDES.map((side) => layout.panes[side].id);
}

/** Defensive validation for layouts loaded from localStorage. */
export function sanitize(value: unknown): WorktreeLayout | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { version?: unknown; root?: unknown; panes?: unknown };
  if (v.version !== 2) return null;

  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();

  const uniqueId = (raw: unknown): string => {
    let id = typeof raw === 'string' && raw !== '' ? raw : newId();
    while (seenIds.has(id)) id = newId();
    seenIds.add(id);
    return id;
  };

  const sanitizeNode = (n: unknown): TileNode | null => {
    if (typeof n !== 'object' || n === null) return null;
    const node = n as {
      type?: unknown;
      id?: unknown;
      view?: unknown;
      minimized?: unknown;
      sessions?: unknown;
      activeSession?: unknown;
      dir?: unknown;
      sizes?: unknown;
      children?: unknown;
    };
    if (node.type === 'leaf') {
      const view: TileView =
        node.view === 'files' || node.view === 'git' || node.view === 'term' || node.view === 'chat' || node.view === 'cli' || node.view === 'debug'
          ? node.view
          : 'term';
      const sessions = (Array.isArray(node.sessions) ? node.sessions : []).filter(
        (s): s is string => {
          if (typeof s !== 'string' || s === '' || seenSessions.has(s)) return false;
          seenSessions.add(s);
          return true;
        },
      );
      const activeSession =
        typeof node.activeSession === 'string' && sessions.includes(node.activeSession)
          ? node.activeSession
          : (sessions[sessions.length - 1] ?? null);
      const leaf: LeafNode = { type: 'leaf', id: uniqueId(node.id), view, sessions, activeSession };
      if (node.minimized === true) leaf.minimized = true;
      return leaf;
    }
    if (node.type === 'split') {
      if (!Array.isArray(node.children)) return null;
      const children = node.children
        .map(sanitizeNode)
        .filter((c): c is TileNode => c !== null);
      if (children.length === 0) return null;
      const dir = node.dir === 'row' ? 'row' : 'column';
      const rawSizes = Array.isArray(node.sizes) ? node.sizes : [];
      const sizes =
        rawSizes.length === children.length && rawSizes.every((s) => typeof s === 'number' && s >= 0)
          ? renormalized(rawSizes as number[])
          : equalSizes(children.length);
      return { type: 'split', id: uniqueId(node.id), dir, sizes, children };
    }
    return null;
  };

  // ペインは leaf のあとに検証する: 同じセッションを両方が持っていたら leaf が勝つ。
  // panes が無い保存データ (ペイン導入前) は既定値で補う。
  const sanitizePane = (side: PaneSide, raw: unknown): PaneState => {
    const p = (typeof raw === 'object' && raw !== null ? raw : {}) as {
      id?: unknown;
      open?: unknown;
      size?: unknown;
      sessions?: unknown;
      cliViews?: unknown;
    };
    const sessions = (Array.isArray(p.sessions) ? p.sessions : []).filter((s): s is string => {
      if (typeof s !== 'string' || s === '' || seenSessions.has(s)) return false;
      seenSessions.add(s);
      return true;
    });
    const cliViews = (Array.isArray(p.cliViews) ? p.cliViews : []).filter(
      (s, i, arr): s is string => typeof s === 'string' && sessions.includes(s) && arr.indexOf(s) === i,
    );
    return {
      id: uniqueId(p.id),
      open: p.open === true,
      size: typeof p.size === 'number' ? clampPaneSize(p.size) : PANE_DEFAULT_SIZE[side],
      sessions,
      cliViews,
    };
  };

  let root: TileNode | null = null;
  if (v.root !== null) {
    const parsed = sanitizeNode(v.root);
    if (!parsed) return null;
    root = normalize(parsed);
  }
  const rawPanes = (typeof v.panes === 'object' && v.panes !== null ? v.panes : {}) as Record<string, unknown>;
  const panes: Panes = {
    right: sanitizePane('right', rawPanes.right),
    bottom: sanitizePane('bottom', rawPanes.bottom),
  };
  return { version: 2, root, panes };
}

// --- 最小化 / 最大化 / 均等割り ------------------------------------------
//
// 最小化は leaf の `minimized` フラグだけ。最大化は「自分以外の leaf が全部
// minimized」で導出するので、状態を二重に持たない。
//
// ⚠ サイズ系の変換はすべて **split の id を振り直して返す**。両ジオメトリ層は
// Group を `${node.id}:${childIds}` でキーし、SplitPanel が defaultSize を凍結
// するため、木を書き換えただけでは画面に反映されない (splitTree.ts の
// equalizeSizesOf のコメントを参照)。

/**
 * 畳まれたタイルが軸方向に占める px。`.tile-header` の実寸 (padding 8px ×2 +
 * 26px + 罫線) にカード枠を足した値。ヘッダーの寸法を変えたらここも合わせる。
 */
export const COLLAPSED_PX = 45;

/** split の id だけ振り直す (leaf.id は不変 = ポータルのコンテンツは remount しない)。 */
function respawnSplitIds(node: TileNode): TileNode {
  if (node.type === 'leaf') return node;
  return { ...node, id: newId(), children: node.children.map(respawnSplitIds) };
}

function mapLeaves(node: TileNode, fn: (leaf: LeafNode) => LeafNode): TileNode {
  if (node.type === 'leaf') return fn(node);
  return { ...node, children: node.children.map((c) => mapLeaves(c, fn)) };
}

function setMinimized(leaf: LeafNode, on: boolean): LeafNode {
  if (!!leaf.minimized === on) return leaf;
  if (on) return { ...leaf, minimized: true };
  const { minimized: _drop, ...rest } = leaf;
  return rest;
}

/**
 * 部分木が丸ごと畳まれているときに `axis` 方向で占める px。1 枚でも展開中の
 * leaf があれば `null` (= 通常どおり % で配分する)。
 *
 * split を軸に沿って測るので、自分の分割方向が軸と同じなら子の和、直交して
 * いれば子の最大値になる。これで `row[A, column[B, C]]` の A を最大化したとき、
 * 右枝は「ヘッダー 2 段ぶんの幅」ではなく 1 本ぶんの幅に畳まれる。
 */
export function collapsedExtent(node: TileNode, axis: 'row' | 'column'): number | null {
  if (node.type === 'leaf') return node.minimized ? COLLAPSED_PX : null;
  const parts = node.children.map((c) => collapsedExtent(c, axis));
  if (parts.some((p) => p === null)) return null;
  const px = parts as number[];
  return node.dir === axis ? px.reduce((a, b) => a + b, 0) : Math.max(...px);
}

/** `leafId` 以外のすべての leaf を畳む。 */
export function maximizeLeaf(root: TileNode, leafId: string): TileNode {
  if (!findLeaf(root, leafId)) return root;
  return respawnSplitIds(mapLeaves(root, (l) => setMinimized(l, l.id !== leafId)));
}

/** すべての leaf の畳みを解除する (サイズは木に残った値がそのまま復活する)。 */
export function restoreAll(root: TileNode): TileNode {
  return respawnSplitIds(mapLeaves(root, (l) => setMinimized(l, false)));
}

/** 1 枚だけ畳み/展開を反転。展開中が 0 枚になる操作は no-op。 */
export function toggleMinimize(root: TileNode, leafId: string): TileNode {
  const all = leaves(root);
  const target = all.find((l) => l.id === leafId);
  if (!target) return root;
  const next = !target.minimized;
  if (next && all.every((l) => l.id === leafId || l.minimized)) return root;
  return respawnSplitIds(mapLeaves(root, (l) => (l.id === leafId ? setMinimized(l, next) : l)));
}

/** `leafId` だけが展開中か (= 最大化されているか)。1 枚しかない木では常に false。 */
export function isMaximized(root: TileNode | null, leafId: string): boolean {
  const all = leaves(root);
  if (all.length < 2) return false;
  return all.every((l) => (l.id === leafId ? !l.minimized : !!l.minimized));
}

/** 全 split を均等割りし、畳みもすべて解除する (最大化からの脱出口を兼ねる)。 */
export function equalize(root: TileNode): TileNode {
  return equalizeSizesOf<LeafNode>(mapLeaves(root, (l) => setMinimized(l, false)));
}
