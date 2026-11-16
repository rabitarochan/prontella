// Tab-group layout inside ONE panel: a split tree whose leaves are tab groups
// (VS Code editor-group style). Pure data + pure operations — no React, no
// Monaco, no xterm — so this module is vitest-covered (components .tsx are not;
// see pj-client-ui-state §0).
//
// This is the CONTENT-AGNOSTIC half of "a tab": the tree only holds tab values
// of some type `T` plus a key function. What a tab shows (a Monaco editor, an
// xterm, an agent chat) is decided by whoever renders the group — the tree
// never knows. Every tabbed panel is an instantiation:
//
//   files panel     T = OpenTabRef ({kind, path})  components/files/editorGroups.ts
//   terminal panel  T = string (session id)        layout/sessionGroups.ts
//   agent panel     T = string (session id)        layout/sessionGroups.ts
//
// The payload-independent structure ops (insert-beside / remove-with-collapse /
// normalize / sizes) live one level down in splitTree.ts, shared with the tile
// tree. Rules that depend on what a tab IS (a file tab may be open in two
// groups at once; a session lives in exactly one) stay in the instantiating
// modules — nothing here assumes either.

import {
  equalizeSizesOf,
  findLeafOf,
  insertBesideLeaf,
  leavesOf,
  newId,
  normalizeOf,
  removeLeafOf,
  setSizesOf,
  updateLeafOf,
  type NodeOf,
  type SplitDir,
  type SplitOf,
} from './splitTree';

export interface TabGroupOf<T> {
  type: 'leaf';
  id: string;
  /** tabs in strip order */
  tabs: T[];
  /** key of the group's active tab, always one of `tabs` (null when empty) */
  activeKey: string | null;
}

export type TabGroupSplitOf<T> = SplitOf<TabGroupOf<T>>;
export type TabGroupNodeOf<T> = NodeOf<TabGroupOf<T>>;

/** The persisted / in-memory state of one panel's tab groups. */
export interface TabGroupsStateOf<T> {
  groups: TabGroupNodeOf<T>;
  /** always the id of a group inside `groups` */
  activeGroupId: string;
}

export interface TabGroupOps<T> {
  keyOf: (tab: T) => string;
  make: (tabs?: T[], activeKey?: string | null) => TabGroupOf<T>;
  /** All groups in stable tree order. */
  all: (root: TabGroupNodeOf<T> | null) => TabGroupOf<T>[];
  find: (root: TabGroupNodeOf<T> | null, groupId: string) => TabGroupOf<T> | null;
  /** Ids of the groups holding `key`, in tree order. */
  holders: (root: TabGroupNodeOf<T>, key: string) => string[];
  /** Make `key` the group's active tab (no-op when the group lacks it). */
  activate: (root: TabGroupNodeOf<T>, groupId: string, key: string) => TabGroupNodeOf<T>;
  /**
   * Insert `tab` into a group at `index` (else the end) and activate it. A
   * group already holding the key just activates it (never duplicates within
   * a group).
   */
  insert: (root: TabGroupNodeOf<T>, groupId: string, tab: T, index?: number) => TabGroupNodeOf<T>;
  /**
   * Remove one tab from one group, fixing activeKey (right neighbor, else
   * left). Does NOT prune a group left empty — callers decide (pruneEmpty).
   */
  remove: (root: TabGroupNodeOf<T>, groupId: string, key: string) => TabGroupNodeOf<T>;
  /**
   * Drop empty groups, keeping at least one group overall (when every group
   * is empty, the first survives as the placeholder). Never returns null, and
   * returns the SAME reference when there is nothing to drop.
   */
  pruneEmpty: (root: TabGroupNodeOf<T>) => TabGroupNodeOf<T>;
  /** remove + pruneEmpty: a group left empty collapses away. */
  close: (root: TabGroupNodeOf<T>, groupId: string, key: string) => TabGroupNodeOf<T>;
  /**
   * Reorder within a group. `toIndex` is the insertion index in the strip
   * with the dragged tab removed (clamped).
   */
  reorder: (root: TabGroupNodeOf<T>, groupId: string, key: string, toIndex: number) => TabGroupNodeOf<T>;
  /**
   * Move a tab from `srcGroupId` into `dstGroupId` (at `index`, else the end)
   * and activate it there. A src group left empty collapses away.
   * src === dst degrades to reorder.
   */
  move: (
    root: TabGroupNodeOf<T>,
    srcGroupId: string,
    key: string,
    dstGroupId: string,
    index?: number,
  ) => TabGroupNodeOf<T>;
  /**
   * Create a new group holding `tab` beside `dstGroupId` (edge drop / the
   * split button). With `source` the tab MOVES (removed from the source
   * group, which collapses if left empty); without it the tab is COPIED.
   * Returns the root unchanged (newGroupId: null) when dst is missing.
   */
  split: (
    root: TabGroupNodeOf<T>,
    dstGroupId: string,
    dir: SplitDir,
    before: boolean,
    tab: T,
    source?: { groupId: string },
  ) => { root: TabGroupNodeOf<T>; newGroupId: string | null };
  setSizes: (root: TabGroupNodeOf<T>, splitId: string, sizes: number[]) => TabGroupNodeOf<T>;
  /** Equal shares everywhere (split ids are respawned — see splitTree.equalizeSizesOf). */
  equalize: (root: TabGroupNodeOf<T>) => TabGroupNodeOf<T>;
}

export function createTabGroupOps<T>(keyOf: (tab: T) => string): TabGroupOps<T> {
  type G = TabGroupOf<T>;
  type N = TabGroupNodeOf<T>;

  const make = (tabs: T[] = [], activeKey: string | null = null): G => ({
    type: 'leaf',
    id: newId(),
    tabs,
    activeKey,
  });

  const all = (root: N | null): G[] => leavesOf<G>(root);
  const find = (root: N | null, groupId: string): G | null => findLeafOf<G>(root, groupId);
  const has = (g: G, key: string): boolean => g.tabs.some((t) => keyOf(t) === key);

  const holders = (root: N, key: string): string[] =>
    all(root)
      .filter((g) => has(g, key))
      .map((g) => g.id);

  const activate = (root: N, groupId: string, key: string): N =>
    updateLeafOf<G>(root, groupId, (g) =>
      g.activeKey !== key && has(g, key) ? { ...g, activeKey: key } : g,
    );

  const insert = (root: N, groupId: string, tab: T, index?: number): N => {
    const key = keyOf(tab);
    return updateLeafOf<G>(root, groupId, (g) => {
      if (has(g, key)) return g.activeKey === key ? g : { ...g, activeKey: key };
      const tabs = [...g.tabs];
      const at = Math.max(0, Math.min(index ?? tabs.length, tabs.length));
      tabs.splice(at, 0, tab);
      return { ...g, tabs, activeKey: key };
    });
  };

  const remove = (root: N, groupId: string, key: string): N =>
    updateLeafOf<G>(root, groupId, (g) => {
      const idx = g.tabs.findIndex((t) => keyOf(t) === key);
      if (idx === -1) return g;
      const tabs = g.tabs.filter((t) => keyOf(t) !== key);
      const neighbor = tabs[idx] ?? tabs[idx - 1];
      const activeKey =
        g.activeKey === key ? (neighbor !== undefined ? keyOf(neighbor) : null) : g.activeKey;
      return { ...g, tabs, activeKey };
    });

  const pruneEmpty = (root: N): N => {
    const groups = all(root);
    const empty = groups.filter((g) => g.tabs.length === 0);
    const removable = empty.length === groups.length ? empty.slice(1) : empty;
    if (removable.length === 0) return root;
    let out: N | null = root;
    for (const g of removable) {
      if (!out) break;
      out = removeLeafOf<G>(out, g.id);
    }
    return normalizeOf<G>(out) ?? make();
  };

  const close = (root: N, groupId: string, key: string): N =>
    pruneEmpty(remove(root, groupId, key));

  const reorder = (root: N, groupId: string, key: string, toIndex: number): N =>
    updateLeafOf<G>(root, groupId, (g) => {
      const from = g.tabs.findIndex((t) => keyOf(t) === key);
      if (from === -1) return g;
      const tabs = [...g.tabs];
      const [tab] = tabs.splice(from, 1);
      const at = Math.max(0, Math.min(toIndex, tabs.length));
      tabs.splice(at, 0, tab);
      return { ...g, tabs };
    });

  const move = (root: N, srcGroupId: string, key: string, dstGroupId: string, index?: number): N => {
    const src = find(root, srcGroupId);
    const dst = find(root, dstGroupId);
    if (!src || !dst) return root;
    const tab = src.tabs.find((t) => keyOf(t) === key);
    if (tab === undefined) return root;
    if (srcGroupId === dstGroupId) {
      return index === undefined ? root : reorder(root, srcGroupId, key, index);
    }
    return pruneEmpty(insert(remove(root, srcGroupId, key), dstGroupId, tab, index));
  };

  const split = (
    root: N,
    dstGroupId: string,
    dir: SplitDir,
    before: boolean,
    tab: T,
    source?: { groupId: string },
  ): { root: N; newGroupId: string | null } => {
    if (!find(root, dstGroupId)) return { root, newGroupId: null };
    const key = keyOf(tab);
    let out: N = root;
    if (source) out = remove(out, source.groupId, key);
    const group = make([tab], key);
    out = insertBesideLeaf<G>(out, dstGroupId, dir, before, group);
    return { root: pruneEmpty(out), newGroupId: group.id };
  };

  return {
    keyOf,
    make,
    all,
    find,
    holders,
    activate,
    insert,
    remove,
    pruneEmpty,
    close,
    reorder,
    move,
    split,
    setSizes: (root, splitId, sizes) => setSizesOf<G>(root, splitId, sizes),
    equalize: (root) => equalizeSizesOf<G>(root),
  };
}
