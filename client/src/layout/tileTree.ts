// Tile layout tree: pure data + pure operations, no React.
// A layout is a tree of splits (row = side by side, column = stacked).
// v2: every leaf is a tabbed workspace — the view (files / git / term / chat)
// is switched INSIDE the tile, and terminal sessions belong to a leaf as tabs.
//
// 木 1 つがワークスペース 1 つぶんで、**タイル 1 枚が worktree 1 つ**を持つ (leaf.root)。
// 同じ木の中に別々の worktree のタイルが並ぶ。同じ worktree のタイルが複数あってもよい
// (タイルを分割すると、同じ worktree のタイルがもう 1 枚できる)。
// ワークスペースを複数持つ側は workspaces.ts。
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

/**
 * 右ペイン / 下ペイン。**タイル 1 枚ごと**に、その中の右端と下端に付く、開閉できる置き場。
 * タイルの本体はアイコンでパネル (ファイル / Git / ターミナル …) を切り替えるが、
 * **パネルを切り替えても表示しっぱなしにしたいタブ** (エージェントやターミナル) を
 * ここへ移して固定する。
 *
 *   ┌ タイル ──────────────────┐
 *   │ ヘッダー                  │
 *   ├─┬──────────────┬────────┤   右ペインはタイル本文の全高、
 *   │ア│ パネル        │ 右     │   下ペインはパネルの下だけ。
 *   │イ├──────────────┤ ペイン │
 *   │コ│ 下ペイン      │        │
 *   └─┴──────────────┴────────┘
 *
 * 本体と違いビューを持たず、種類の混ざったタブ (ターミナル / エージェント /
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
   * leaf.id と同じ空間の id。タブ転送レジストリー・永続化スロットのキーになり、
   * ファイルのパネルからは「別のタイル」として見える。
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

// タイルの中に入るので控えめにしてある (タイルは画面を分割した 1 区画でしかない)。
export const PANE_DEFAULT_SIZE: Record<PaneSide, number> = { right: 360, bottom: 220 };
export const PANE_MIN_SIZE = 120;
/** 保存値の上限。実際の上限は描画側がタイルの実寸に合わせて決める。 */
export const PANE_MAX_SIZE = 4000;

export function makePane(side: PaneSide): PaneState {
  return { id: newId(), open: false, size: PANE_DEFAULT_SIZE[side], sessions: [], cliViews: [] };
}

export function defaultPanes(): Panes {
  return { right: makePane('right'), bottom: makePane('bottom') };
}

/** タイルが持つ worktree。 */
export interface TileOwner {
  repoId: string;
  /** worktree のパス。タイルの中身 (ファイル・Git・セッション) はすべてここを基点にする。 */
  root: string;
}

export interface LeafNode extends TileOwner {
  type: 'leaf';
  id: string;
  view: TileView;
  /** owned terminal session ids, in tab order */
  sessions: string[];
  activeSession: string | null;
  /** 畳まれている (ヘッダー / 縦レールだけ表示)。最大化は「自分以外が全部 minimized」で導出する */
  minimized?: boolean;
  /** このタイルの右ペイン / 下ペイン。タイルと一緒に動き、タイルを閉じれば一緒に消える。 */
  panes: Panes;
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

export interface TileLayout {
  version: 2;
  root: TileNode | null;
}

/** worktree を開いたときの最初のタイルのビュー。 */
export const DEFAULT_TILE_VIEW: TileView = 'files';

export function makeLeaf(view: TileView, owner: TileOwner): LeafNode {
  return {
    type: 'leaf',
    id: newId(),
    repoId: owner.repoId,
    root: owner.root,
    view,
    sessions: [],
    activeSession: null,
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
 *
 * 新しいタイルは元のタイルと同じ worktree を持つ (同じ worktree をもう 1 枚開く操作)。
 * `leafId` が無ければ何もしない (newLeafId は null)。
 */
export function splitLeaf(
  root: TileNode,
  leafId: string,
  dir: 'row' | 'column',
  view: TileView = 'term',
): { root: TileNode; newLeafId: string | null } {
  const source = findLeaf(root, leafId);
  if (!source) return { root, newLeafId: null };
  const newLeaf = makeLeaf(view, source);
  return { root: insertBesideLeaf<LeafNode>(root, leafId, dir, false, newLeaf), newLeafId: newLeaf.id };
}

/**
 * 部分木 (タイル 1 枚でも、分割ごとでも) を `targetLeafId` の隣へ入れる。worktree を開く
 * 操作の本体 — 新しいタイル 1 枚か、以前の版が worktree ごとに保存していたタイル一式を入れる。
 * `targetLeafId` が null / 見つからないときは、木の末尾のタイルの右隣へ。木が空ならそれが木になる。
 */
export function insertSubtree(
  root: TileNode | null,
  subtree: TileNode,
  targetLeafId: string | null,
  dir: 'row' | 'column' = 'row',
  before = false,
): TileNode {
  if (!root) return subtree;
  const all = leaves(root);
  const target = all.find((l) => l.id === targetLeafId) ?? all[all.length - 1];
  // 入れた分割が親と同じ向きなら、normalize が 1 段にまとめる
  return normalize(insertBesideLeaf<LeafNode>(root, target.id, dir, before, subtree)) ?? subtree;
}

/**
 * 足したばかりの `added` (タイル 1 枚、またはタイル一式) が入った分割の取り分を、等分にする。
 * insertSubtree は隣の取り分を半分もらうので、同じ行へ足し続けると 50 / 25 / 12.5 … と
 * 後から足したものほど細くなる。並べる操作では、その行を分け直すほうが自然。
 * (分割の子が変わると Group ごと作り直されるので、取り分は木から読み直される。)
 *
 * `added` が分割で、入れた先と同じ向きだった場合は normalize が 1 段にまとめていて
 * `added` 自身は木に残っていない。そのときは、その先頭のタイルがいる分割を等分にする
 * (まとめられた子が、それぞれ 1 つぶんとして数えられる)。
 */
export function equalizeSiblingsOf(root: TileNode, added: TileNode): TileNode {
  const equalizeParentOf = (childId: string): TileNode | null => {
    let hit = false;
    const rec = (node: TileNode): TileNode => {
      if (node.type === 'leaf') return node;
      if (node.children.some((c) => c.id === childId)) {
        hit = true;
        return { ...node, sizes: equalSizes(node.children.length) };
      }
      return { ...node, children: node.children.map(rec) };
    };
    const out = rec(root);
    return hit ? out : null;
  };
  return equalizeParentOf(added.id) ?? equalizeParentOf(leaves(added)[0].id) ?? root;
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
 * Attach sessions that no leaf owns yet as tabs of a tile **of the same
 * worktree** (`session.root` === `leaf.root`): `preferLeafId` if it is one,
 * else the first term-view leaf, else the first leaf. Does NOT switch the
 * target leaf's view — adoption is a background event. Returns the same object
 * when nothing changed.
 *
 * その worktree のタイルがこの木に 1 枚も無ければ据え置く (タイルを作らない)。
 * セッションはサーバーで動き続けていて、その worktree を開いたときに入る。
 *
 * kind ルーティング: chat (SDK) セッションは chat ビューの leaf にだけ
 * 養子縁組する (term タイルに xterm として現れないように)。受け皿の chat
 * leaf が無ければ据え置く — 作成元タブが place コールバックで明示的に引き取る。
 *
 * 「誰も持っていない」の判定はこの木の中だけ。ワークスペースが複数あるときは、
 * 呼び出し側がほかの木の持ち物を先に除く (workspaces.ts の adoptAll)。
 */
export function adoptSessions(
  layout: TileLayout,
  sessions: { id: string; kind?: string; root: string }[],
  preferLeafId: string | null,
): TileLayout {
  if (!layout.root) return layout;
  const all = leaves(layout.root);
  // ペインが所有するセッションも「置き場が決まっている」。数えないと、ペインへ移した
  // セッションを次のポーリングでタイルの本体へ引き戻してしまう。
  const owned = new Set(all.flatMap((l) => [...l.sessions, ...paneSessionIds(l)]));
  const unplaced = sessions.filter((s) => !owned.has(s.id));
  if (unplaced.length === 0) return layout;

  let root = layout.root;
  let changed = false;
  for (const session of unplaced) {
    const current = leaves(root).filter((l) => l.root === session.root);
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
export function pruneSessions(layout: TileLayout, liveIds: string[]): TileLayout {
  const live = new Set(liveIds);
  let changed = false;
  const rec = (node: TileNode): TileNode => {
    if (node.type === 'leaf') {
      const sessions = node.sessions.filter((s) => live.has(s));
      let panes = node.panes;
      for (const side of PANE_SIDES) {
        const pane = panes[side];
        const kept = pane.sessions.filter((s) => live.has(s));
        if (kept.length === pane.sessions.length) continue;
        panes = { ...panes, [side]: { ...pane, sessions: kept, cliViews: pane.cliViews.filter((s) => live.has(s)) } };
      }
      if (sessions.length === node.sessions.length && panes === node.panes) return node;
      changed = true;
      const activeSession =
        node.activeSession && sessions.includes(node.activeSession)
          ? node.activeSession
          : (sessions[sessions.length - 1] ?? null);
      return { ...node, sessions, activeSession, panes };
    }
    return { ...node, children: node.children.map(rec) };
  };
  const root = layout.root ? rec(layout.root) : null;
  return changed ? { ...layout, root } : layout;
}

// --- ペイン / セッションの所有 ---------------------------------------------

/**
 * セッションの持ち主: タイルの本体 (`pane` なし。ビューのタブとして出る) か、
 * そのタイルのペイン (`pane` あり)。
 */
export interface SessionOwner {
  leafId: string;
  pane?: PaneSide;
}

/** タイルのペインが持っているセッション id (右 → 下の順)。 */
export function paneSessionIds(leaf: LeafNode): string[] {
  return PANE_SIDES.flatMap((side) => leaf.panes[side].sessions);
}

/**
 * そのセッションを持っている場所を全部返す。不変条件では 1 つ以下だが、破れた状態
 * (2 つ以上) からも moveSessionTo が立て直せるよう、最初の 1 つで止めない。
 */
export function ownersOfSession(layout: TileLayout, sessionId: string): SessionOwner[] {
  return leaves(layout.root).flatMap((l): SessionOwner[] => [
    ...(l.sessions.includes(sessionId) ? [{ leafId: l.id }] : []),
    ...PANE_SIDES.filter((side) => l.panes[side].sessions.includes(sessionId)).map((side) => ({
      leafId: l.id,
      pane: side,
    })),
  ]);
}

export function ownerOfSession(layout: TileLayout, sessionId: string): SessionOwner | null {
  return ownersOfSession(layout, sessionId)[0] ?? null;
}

function sameOwner(a: SessionOwner, b: SessionOwner): boolean {
  return a.leafId === b.leafId && a.pane === b.pane;
}

/** タイルのペインを 1 つ書き換える。タイルが無い / 何も変わらないときは同じ参照を返す。 */
function updatePane(
  layout: TileLayout,
  leafId: string,
  side: PaneSide,
  patch: (pane: PaneState) => PaneState,
): TileLayout {
  if (!layout.root) return layout;
  const leaf = findLeaf(layout.root, leafId);
  if (!leaf) return layout;
  const next = patch(leaf.panes[side]);
  if (next === leaf.panes[side]) return layout;
  return { ...layout, root: updateLeaf(layout.root, leafId, (l) => ({ ...l, panes: { ...l.panes, [side]: next } })) };
}

/** ペインの所有にセッションを足す。`cli` = CLI チャット画面で見せる PTY。 */
export function appendPaneSession(
  layout: TileLayout,
  leafId: string,
  side: PaneSide,
  sessionId: string,
  cli = false,
): TileLayout {
  return updatePane(layout, leafId, side, (pane) => {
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

export function removePaneSession(
  layout: TileLayout,
  leafId: string,
  side: PaneSide,
  sessionId: string,
): TileLayout {
  return updatePane(layout, leafId, side, (pane) =>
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
 * タイルの本体とペインが同時に持ってしまう。
 *
 * 何も変わらないとき (既に target だけが持っている / 行き先のタイルが無い) は同じ参照を返す。
 * `cli` はペインへ移すときだけ意味を持つ (タイルの本体ではビューが見せ方を決める)。
 */
export function moveSessionTo(
  layout: TileLayout,
  sessionId: string,
  target: SessionOwner,
  opts: { cli?: boolean } = {},
): TileLayout {
  if (!layout.root || !findLeaf(layout.root, target.leafId)) return layout;
  const owners = ownersOfSession(layout, sessionId);
  if (owners.length === 1 && sameOwner(owners[0], target)) return layout;

  let out = layout;
  for (const from of owners) {
    if (sameOwner(from, target)) continue;
    out = from.pane
      ? removePaneSession(out, from.leafId, from.pane, sessionId)
      : { ...out, root: out.root && removeSession(out.root, from.leafId, sessionId) };
  }
  if (target.pane) return appendPaneSession(out, target.leafId, target.pane, sessionId, opts.cli ?? false);
  return out.root ? { ...out, root: appendSession(out.root, target.leafId, sessionId) } : out;
}

/** セッションを、この木の全ての持ち主 (タイルの本体・ペイン) から外す。居なければ同じ参照。 */
export function dropSession(layout: TileLayout, sessionId: string): TileLayout {
  let out = layout;
  for (const from of ownersOfSession(layout, sessionId)) {
    out = from.pane
      ? removePaneSession(out, from.leafId, from.pane, sessionId)
      : { ...out, root: out.root && removeSession(out.root, from.leafId, sessionId) };
  }
  return out;
}

export function setPaneOpen(
  layout: TileLayout,
  leafId: string,
  side: PaneSide,
  open: boolean,
): TileLayout {
  return updatePane(layout, leafId, side, (pane) => (pane.open === open ? pane : { ...pane, open }));
}

export function clampPaneSize(size: number): number {
  if (!Number.isFinite(size)) return PANE_MIN_SIZE;
  return Math.min(PANE_MAX_SIZE, Math.max(PANE_MIN_SIZE, Math.round(size)));
}

export function setPaneSize(
  layout: TileLayout,
  leafId: string,
  side: PaneSide,
  size: number,
): TileLayout {
  const next = clampPaneSize(size);
  return updatePane(layout, leafId, side, (pane) => (pane.size === next ? pane : { ...pane, size: next }));
}

/** 全タイルのペインの id (leaf id と同じ空間。永続化スライスの生存判定に使う)。 */
export function paneIds(layout: TileLayout): string[] {
  return leaves(layout.root).flatMap((l) => PANE_SIDES.map((side) => l.panes[side].id));
}

/**
 * Defensive validation for layouts loaded from localStorage.
 *
 * - `fallback`: worktree を持たないタイル (`repoId` / `root` が無い) に与える持ち主。以前の版は
 *   レイアウトを worktree ごとに保存していて、タイルは持ち主を持っていなかった — その
 *   保存データを読むときに、保存キーの worktree を渡す。渡さなければ、持ち主の無い
 *   タイルは捨てる。
 * - `seenIds` / `seenSessions`: 複数の木 (ワークスペース) を続けて検証するときに渡す。
 *   id とセッションの持ち主は、全部の木を通して重ならない。
 */
export function sanitize(
  value: unknown,
  opts: { fallback?: TileOwner; seenIds?: Set<string>; seenSessions?: Set<string> } = {},
): TileLayout | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { version?: unknown; root?: unknown; panes?: unknown };
  if (v.version !== 2) return null;

  const seenIds = opts.seenIds ?? new Set<string>();
  const seenSessions = opts.seenSessions ?? new Set<string>();
  const nonEmpty = (s: unknown): s is string => typeof s === 'string' && s !== '';

  const uniqueId = (raw: unknown): string => {
    let id = typeof raw === 'string' && raw !== '' ? raw : newId();
    while (seenIds.has(id)) id = newId();
    seenIds.add(id);
    return id;
  };

  // タイルのペインは、木を検証し終えてから検証する (下の 2 パス目)。1 パスで済ませると
  // 「同じセッションを本体とペインが持っていたらどちらが勝つか」「id が重なったら
  // どちらを振り直すか」が木の走査順で変わる。ここでは保存値を控えておくだけ。
  const rawPanesOf = new Map<string, unknown>();

  const sanitizeNode = (n: unknown): TileNode | null => {
    if (typeof n !== 'object' || n === null) return null;
    const node = n as {
      type?: unknown;
      id?: unknown;
      view?: unknown;
      minimized?: unknown;
      sessions?: unknown;
      activeSession?: unknown;
      panes?: unknown;
      repoId?: unknown;
      root?: unknown;
      dir?: unknown;
      sizes?: unknown;
      children?: unknown;
    };
    if (node.type === 'leaf') {
      const owner: TileOwner | undefined =
        nonEmpty(node.repoId) && nonEmpty(node.root) ? { repoId: node.repoId, root: node.root } : opts.fallback;
      // どの worktree のタイルか分からなければ描けない (セッションを取り込む前に落とす)
      if (!owner) return null;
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
      // panes は仮置き。2 パス目で必ず差し替える
      const leaf: LeafNode = {
        type: 'leaf',
        id: uniqueId(node.id),
        repoId: owner.repoId,
        root: owner.root,
        view,
        sessions,
        activeSession,
        panes: defaultPanes(),
      };
      if (node.minimized === true) leaf.minimized = true;
      rawPanesOf.set(leaf.id, node.panes);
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

  // 同じセッションをタイルの本体とペインが持っていたら本体が勝つ (本体は 1 パス目で
  // 先に seenSessions へ入っている)。panes が無い保存データ (ペイン導入前) は既定値で補う。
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
  if (root) {
    // ペインを worktree に 1 組 (layout.panes) 持っていた試作版の保存データは、最初の
    // タイルのペインとして引き継ぐ。id がそのままなので、そこに置いたファイルタブと
    // 未保存の編集も付いてくる (引き継がなくてもターミナルはタイルへ戻るが、ファイルタブは
    // 持ち主の id を失って刈られる)。
    const first = leaves(root)[0];
    if (v.panes !== undefined && rawPanesOf.get(first.id) === undefined) rawPanesOf.set(first.id, v.panes);
    root = mapLeaves(root, (l) => {
      const saved = rawPanesOf.get(l.id);
      const raw = (typeof saved === 'object' && saved !== null ? saved : {}) as Record<string, unknown>;
      return { ...l, panes: { right: sanitizePane('right', raw.right), bottom: sanitizePane('bottom', raw.bottom) } };
    });
  }
  return { version: 2, root };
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

/** 全タイルを書き換える (並びの形と分割の id はそのまま)。 */
export function mapLeaves(node: TileNode, fn: (leaf: LeafNode) => LeafNode): TileNode {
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
