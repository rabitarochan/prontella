// Session tab groups inside ONE session panel (a tile's terminal view, its
// agent view, the terminal monitor, the scratch terminal): the shared tab-group
// core (layout/tabGroups.ts) instantiated with T = string (a session id).
// Pure data + pure operations — no React, no xterm — so this module is
// vitest-covered (components .tsx are not; see pj-client-ui-state §0).
//
// The tree never knows what a session tab SHOWS (an xterm, an agent chat) —
// that is the panel's content renderer (components/tabs/SessionTabsPanel.tsx).
//
// OWNERSHIP INVARIANT: the tile tree (layout/tileTree.ts) stays the single
// source of truth for "which tile owns which session" (leaf.sessions /
// leaf.activeSession). This tree only PARTITIONS that id set into groups and
// follows it one-way through syncSessions(). Nothing here creates, kills or
// re-homes a session across tiles.
//
// Difference from editorGroups.ts that is easy to get wrong: a file tab may be
// open in two groups at once (they share one Monaco model), but one session
// lives in EXACTLY ONE group — its DOM node can only have one parent. So
// splitWithSession always MOVES; there is no copy variant, and none of the
// reference-counting helpers (groupsWithKey / orphanedKeysAfter) exist here.

import { equalSizes, newId, normalizeOf, renormalized, type SplitDir } from './splitTree';
import {
  createTabGroupOps,
  type TabGroupNodeOf,
  type TabGroupOf,
  type TabGroupSplitOf,
} from './tabGroups';

/** tabs: owned session ids in tab order / activeKey: the active session id */
export type SessionGroup = TabGroupOf<string>;
export type SessionGroupSplit = TabGroupSplitOf<string>;
export type SessionGroupNode = TabGroupNodeOf<string>;

const ops = createTabGroupOps<string>((id) => id);

export const makeSessionGroup = ops.make;

/** All groups in stable tree order. */
export const allSessionGroups = ops.all;

export const findSessionGroup = ops.find;

/** The group holding `sessionId`, or null. At most one group can hold it. */
export function groupOfSession(root: SessionGroupNode, sessionId: string): SessionGroup | null {
  return allSessionGroups(root).find((g) => g.tabs.includes(sessionId)) ?? null;
}

/** Make `sessionId` the group's active tab (no-op when the group lacks it). */
export const activateSession = ops.activate;

/**
 * Insert `sessionId` into a group at `index` (else the end) and activate it.
 * A group already holding it just activates it (never duplicates).
 */
export const insertSessionInGroup = ops.insert;

/**
 * Drop empty groups, keeping at least one group overall (when every group is
 * empty, the first survives as the placeholder). Never returns null.
 */
export const pruneEmptySessionGroups = ops.pruneEmpty;

/**
 * Close one session tab in one group; a group left empty collapses away
 * (unless it is the panel's last group, which stays as the placeholder).
 */
export const closeSessionInGroup = ops.close;

/**
 * Reorder within a group. `toIndex` is the insertion index in the strip with
 * the dragged tab removed (clamped).
 */
export const reorderSession = ops.reorder;

/**
 * Move a session from `srcGroupId` into `dstGroupId` (at `index`, else the
 * end) and activate it there. A src group left empty collapses away.
 * src === dst degrades to reorderSession.
 */
export const moveSessionToGroup = ops.move;

/**
 * Create a new group holding `sessionId` beside `dstGroupId` (edge drop / the
 * split button). Always a MOVE — the session leaves `sourceGroupId`, which
 * collapses if left empty (a session cannot live in two groups).
 *
 * Returns the root unchanged (newGroupId: null) when the move would be a
 * no-op: dst missing, the source does not hold the session, or splitting a
 * group off itself while it holds only that one session (the source would
 * collapse right back, churning ids for no layout change).
 */
export function splitWithSession(
  root: SessionGroupNode,
  dstGroupId: string,
  dir: SplitDir,
  before: boolean,
  sessionId: string,
  sourceGroupId: string,
): { root: SessionGroupNode; newGroupId: string | null } {
  const src = findSessionGroup(root, sourceGroupId);
  if (!findSessionGroup(root, dstGroupId) || !src || !src.tabs.includes(sessionId)) {
    return { root, newGroupId: null };
  }
  if (sourceGroupId === dstGroupId && src.tabs.length === 1) {
    return { root, newGroupId: null };
  }
  return ops.split(root, dstGroupId, dir, before, sessionId, { groupId: sourceGroupId });
}

export const setSessionGroupSizes = ops.setSizes;

/** すべてのセッショングループを均等割りする (split の id は振り直される)。 */
export const equalizeSessionGroupSizes = ops.equalize;

/**
 * One-way follow of the owner's session list (tileTree's leaf.sessions) —
 * the one-level-down twin of tileTree.adoptSessions:
 * - ids no group holds yet are appended to `preferGroupId` (else the first
 *   group) and become that group's active tab, in `ownedIds` order
 * - ids no longer owned are dropped from every group, and groups left empty
 *   collapse (the last group survives as the placeholder)
 *
 * Returns the SAME reference when nothing changed, so callers can run it from
 * a render-driven effect without looping.
 */
export function syncSessions(
  root: SessionGroupNode,
  ownedIds: string[],
  preferGroupId: string | null,
  /** id ごとの受け皿グループ (存在すればこちらが preferGroupId より優先。null = 既定へ)。
   *  ターミナルモニターが「同じ worktree のセッションが居るグループへ」を実現するのに使う。 */
  preferFor?: (sessionId: string, root: SessionGroupNode) => string | null,
): SessionGroupNode {
  const owned = new Set(ownedIds);
  const groups = allSessionGroups(root);
  const placed = new Set(groups.flatMap((g) => g.tabs));
  const stale = groups.flatMap((g) =>
    g.tabs.filter((s) => !owned.has(s)).map((s) => ({ groupId: g.id, sessionId: s })),
  );
  const missing = ownedIds.filter((id) => !placed.has(id));
  if (stale.length === 0 && missing.length === 0) return root;

  let out = root;
  for (const { groupId, sessionId } of stale) out = ops.remove(out, groupId, sessionId);
  if (missing.length > 0) {
    const target =
      (preferGroupId && findSessionGroup(out, preferGroupId)) || allSessionGroups(out)[0];
    if (!target) {
      out = makeSessionGroup(missing, missing[missing.length - 1]);
    } else {
      for (const id of missing) {
        const own = preferFor?.(id, out) ?? null;
        const dst = (own && findSessionGroup(out, own)) || target;
        out = insertSessionInGroup(out, dst.id, id);
      }
    }
  }
  return pruneEmptySessionGroups(out);
}

/**
 * Defensive validation for a tree loaded from localStorage. Same policy as
 * tileTree.sanitize: regenerate missing/duplicate ids, drop duplicate session
 * ids (the "exactly one group" invariant), renormalize sizes.
 *
 * 旧形式 (`sessions` / `activeId` — ターミナル専用だった頃の保存データ) も読む。
 * 書き戻しは常に新形式 (`tabs` / `activeKey`)。
 */
export function sanitizeSessionGroups(value: unknown): SessionGroupNode | null {
  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();

  const uniqueId = (raw: unknown): string => {
    let id = typeof raw === 'string' && raw !== '' ? raw : newId();
    while (seenIds.has(id)) id = newId();
    seenIds.add(id);
    return id;
  };

  const rec = (n: unknown): SessionGroupNode | null => {
    if (typeof n !== 'object' || n === null) return null;
    const node = n as {
      type?: unknown;
      id?: unknown;
      tabs?: unknown;
      activeKey?: unknown;
      sessions?: unknown;
      activeId?: unknown;
      dir?: unknown;
      sizes?: unknown;
      children?: unknown;
    };
    if (node.type === 'leaf') {
      const rawTabs = Array.isArray(node.tabs) ? node.tabs : Array.isArray(node.sessions) ? node.sessions : [];
      const tabs = rawTabs.filter((s): s is string => {
        if (typeof s !== 'string' || s === '' || seenSessions.has(s)) return false;
        seenSessions.add(s);
        return true;
      });
      const rawActive = typeof node.activeKey === 'string' ? node.activeKey : node.activeId;
      const activeKey =
        typeof rawActive === 'string' && tabs.includes(rawActive)
          ? rawActive
          : (tabs[tabs.length - 1] ?? null);
      return { type: 'leaf', id: uniqueId(node.id), tabs, activeKey };
    }
    if (node.type === 'split') {
      if (!Array.isArray(node.children)) return null;
      const children = node.children.map(rec).filter((c): c is SessionGroupNode => c !== null);
      if (children.length === 0) return null;
      const dir: SplitDir = node.dir === 'row' ? 'row' : 'column';
      const rawSizes = Array.isArray(node.sizes) ? node.sizes : [];
      const sizes =
        rawSizes.length === children.length &&
        rawSizes.every((s) => typeof s === 'number' && s >= 0)
          ? renormalized(rawSizes as number[])
          : equalSizes(children.length);
      return { type: 'split', id: uniqueId(node.id), dir, sizes, children };
    }
    return null;
  };

  const root = rec(value);
  if (!root) return null;
  return normalizeOf<SessionGroup>(root);
}
