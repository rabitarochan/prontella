// Editor-group layout inside ONE files panel (tile leaf): a split tree whose
// leaves are tab groups, VS Code editor-group style. Pure data + pure
// operations — no React, no Monaco — so this module is vitest-covered
// (components .tsx are not; see pj-client-ui-state §0).
//
// The tree shape and the generic tab ops (activate / insert / close / reorder /
// move / split) are the shared tab-group core in layout/tabGroups.ts,
// instantiated here with T = OpenTabRef. What stays in this file is what only a
// FILE tab needs: path rename/removal, reference counting, eviction.
//
// The tree holds TAB REFERENCES only. File runtime state (content / draft /
// dirty / error) lives in the panel's flat per-key pool: a tab open in two
// groups shares one pool entry (and one Monaco model), which is what makes
// "draft/dirty is per file" hold by construction. Reference counting is
// DERIVED from the tree (groupsWithKey / orphanedKeysAfter) — there is no
// separate counter state to drift out of sync.

import { refKey, tabKey, type OpenTabRef, type TabKind } from '../../editorState';
import { updateLeafOf, type SplitDir } from '../../layout/splitTree';
import {
  createTabGroupOps,
  type TabGroupNodeOf,
  type TabGroupOf,
  type TabGroupSplitOf,
} from '../../layout/tabGroups';

/** tabs: open tabs in strip order / activeKey: tabKey(kind, path) of the active tab */
export type EditorGroup = TabGroupOf<OpenTabRef>;
export type GroupSplit = TabGroupSplitOf<OpenTabRef>;
export type GroupNode = TabGroupNodeOf<OpenTabRef>;

const ops = createTabGroupOps<OpenTabRef>(refKey);

export const makeGroup = ops.make;

/** All groups in stable tree order. */
export const allGroups = ops.all;

export const findGroup = ops.find;

/** Ids of the groups holding `key`, in tree order. length == the key's ref count. */
export const groupsWithKey = ops.holders;

/** Every distinct tab key in the tree, ordered by first appearance. This is the
 *  panel's resource pool key set (models / file entries / drafts follow it). */
export function distinctKeys(root: GroupNode): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of allGroups(root)) {
    for (const t of g.tabs) {
      const k = refKey(t);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
  }
  return out;
}

/** Every distinct tab ref in the tree, ordered by first appearance — the
 *  refs the panel's file-entry pool must hold. */
export function distinctRefs(root: GroupNode): OpenTabRef[] {
  const seen = new Set<string>();
  const out: OpenTabRef[] = [];
  for (const g of allGroups(root)) {
    for (const t of g.tabs) {
      const k = refKey(t);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(t);
      }
    }
  }
  return out;
}

/** Keys referenced in `before` that no group references in `after` — exactly
 *  the resources (model, file entry, draft, per-path refs) safe to dispose. */
export function orphanedKeysAfter(before: GroupNode, after: GroupNode): string[] {
  const alive = new Set(distinctKeys(after));
  return distinctKeys(before).filter((k) => !alive.has(k));
}

/** Make `key` the group's active tab (no-op when the group doesn't hold it). */
export const activateTab = ops.activate;

/** Add `ref` to the group (at the end) and activate it; already open in the
 *  group → just activate. Other groups holding the same key are untouched —
 *  like VS Code, opening a file targets the active group regardless. */
export function openTabInGroup(root: GroupNode, groupId: string, ref: OpenTabRef): GroupNode {
  return ops.insert(root, groupId, ref);
}

/**
 * Drop empty groups, keeping at least one group overall (when every group is
 * empty, the first survives as the placeholder). Never returns null.
 */
export const pruneEmptyGroups = ops.pruneEmpty;

/** Close one tab in one group; a group left empty collapses away (unless it is
 *  the panel's last group, which stays as the placeholder). */
export const closeTabInGroup = ops.close;

/** `path` が `base` 自身、または `base + '/'` 配下(= ディレクトリー操作の巻き込み対象)か。 */
export function pathIsWithin(path: string, base: string): boolean {
  return path === base || path.startsWith(base + '/');
}

/**
 * ファイル/ディレクトリーのリネームで `path` がどう変わるかを返す: `from` と完全一致、
 * または `from + '/'` 配下(ディレクトリーリネーム)なら新パス、無関係なら null。
 */
export function renamedPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(from + '/')) return to + path.slice(from.length);
  return null;
}

/**
 * 削除 (`target` とその配下) に該当するタブ参照を全グループから取り除く。
 * activeKey が消えたグループは closeTabInGroup と同じ「右隣、なければ左隣」ルールで
 * 生き残りタブへ引き継ぎ、空になったグループは畳む (最後の 1 グループは残る)。
 */
export function removeTabPaths(root: GroupNode, target: string): GroupNode {
  let out = root;
  for (const g of allGroups(root)) {
    out = updateLeafOf<EditorGroup>(out, g.id, (leaf) => {
      const keep = leaf.tabs.filter((t) => !pathIsWithin(t.path, target));
      if (keep.length === leaf.tabs.length) return leaf;
      let activeKey = leaf.activeKey;
      if (activeKey !== null && !keep.some((t) => refKey(t) === activeKey)) {
        const idx = leaf.tabs.findIndex((t) => refKey(t) === activeKey);
        const kept = new Set(keep.map((t) => refKey(t)));
        let next: string | null = null;
        for (let i = idx + 1; i < leaf.tabs.length && next === null; i++) {
          if (kept.has(refKey(leaf.tabs[i]))) next = refKey(leaf.tabs[i]);
        }
        for (let i = idx - 1; i >= 0 && next === null; i--) {
          if (kept.has(refKey(leaf.tabs[i]))) next = refKey(leaf.tabs[i]);
        }
        activeKey = next;
      }
      return { ...leaf, tabs: keep, activeKey };
    });
  }
  return pruneEmptyGroups(out);
}

/**
 * リネーム (`from` → `to`) を全グループのタブ参照と activeKey に反映する。
 * 書き換え後に同一グループ内でキーが重複した場合は先勝ちで dedupe する
 * (「グループ内で同一キーは重複しない」不変条件の維持。新パスのタブが既に同じ
 * グループにあるのはロードエラー中のタブ等の稀なケースのみ)。
 */
export function renameTabPaths(root: GroupNode, from: string, to: string): GroupNode {
  let out = root;
  for (const g of allGroups(root)) {
    out = updateLeafOf<EditorGroup>(out, g.id, (leaf) => {
      let changed = false;
      const seen = new Set<string>();
      const tabs: OpenTabRef[] = [];
      for (const t of leaf.tabs) {
        const np = renamedPath(t.path, from, to);
        const nt = np === null ? t : { ...t, path: np };
        if (nt !== t) changed = true;
        const k = refKey(nt);
        if (seen.has(k)) {
          changed = true;
          continue;
        }
        seen.add(k);
        tabs.push(nt);
      }
      if (!changed) return leaf;
      let activeKey = leaf.activeKey;
      if (activeKey !== null) {
        const sep = activeKey.indexOf(':');
        const kind = activeKey.slice(0, sep) as TabKind;
        const np = renamedPath(activeKey.slice(sep + 1), from, to);
        if (np !== null) activeKey = tabKey(kind, np);
      }
      return { ...leaf, tabs, activeKey };
    });
  }
  return out;
}

/** Reorder within a group. `toIndex` is the insertion index in the strip with
 *  the dragged tab removed (clamped). */
export const reorderTab = ops.reorder;

/** Insert `ref` into a group at `index` (else the end) and activate it; a group
 *  already holding the key just activates it (never duplicates within a group). */
export const insertTabInGroup = ops.insert;

/**
 * Move a tab from `srcGroupId` into `dstGroupId` (at `index`, else the end)
 * and activate it there. If dst already holds the same key, the drop just
 * activates the existing tab (never duplicates within a group). A src group
 * left empty collapses away. src === dst degrades to reorderTab.
 */
export const moveTabToGroup = ops.move;

/**
 * Create a new group holding `ref` beside `dstGroupId` (edge drop / the split
 * button). With `source` given the tab MOVES (removed from the source group,
 * which collapses if left empty); without it the tab is COPIED (split button —
 * the same key then lives in both groups, sharing one model/draft).
 * Returns the root unchanged (newGroupId: null) when dst is missing.
 */
export function splitWithTab(
  root: GroupNode,
  dstGroupId: string,
  dir: SplitDir,
  before: boolean,
  ref: OpenTabRef,
  source?: { groupId: string },
): { root: GroupNode; newGroupId: string | null } {
  return ops.split(root, dstGroupId, dir, before, ref, source);
}

/**
 * Pick the tab to auto-close when the panel would exceed its open-files cap.
 * Mirrors the old flat-tab eviction rules via `isEvictable` (caller supplies
 * "loaded and not dirty") plus two structural rules of its own: never a key in
 * `excludeKeys` (the tab being opened / the previously active tab), and never
 * a key open in more than one group (closing one ref would free no resources).
 */
export function pickEviction(
  root: GroupNode,
  opts: { excludeKeys: Iterable<string>; isEvictable: (key: string) => boolean },
): { groupId: string; key: string } | null {
  const exclude = new Set(opts.excludeKeys);
  for (const g of allGroups(root)) {
    for (const t of g.tabs) {
      const key = refKey(t);
      if (exclude.has(key)) continue;
      if (groupsWithKey(root, key).length !== 1) continue;
      if (!opts.isEvictable(key)) continue;
      return { groupId: g.id, key };
    }
  }
  return null;
}

export const setGroupSizes = ops.setSizes;

/** すべてのエディターグループを均等割りする (split の id は振り直される)。 */
export const equalizeGroupSizes = ops.equalize;

export { tabKey };
