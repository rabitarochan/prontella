// Generic split-tree structure ops, shared by the tile layout (tileTree.ts)
// and the editor-group layout inside a files panel (components/files/
// editorGroups.ts). Pure data + pure operations, no React. Only the leaf
// payload differs between the two trees, so the payload type is generic and
// just the structural invariants live here:
// - a split's children.length >= 2 after normalize (single-child splits collapse)
// - sizes are percentages summing to 100, same length as children

export type SplitDir = 'row' | 'column';

export interface LeafBase {
  type: 'leaf';
  id: string;
}

export interface SplitOf<L extends LeafBase> {
  type: 'split';
  id: string;
  dir: SplitDir;
  /** percentages, same length as children */
  sizes: number[];
  /** invariant after normalize: length >= 2 */
  children: NodeOf<L>[];
}

export type NodeOf<L extends LeafBase> = L | SplitOf<L>;

/**
 * タイル / ペイン / グループ / 分割の id。16 桁の hex (64 ビット)。
 *
 * 一意性は 1 つの木の中だけでは足りない: タイルとペインの id は Monaco のモデルの名前空間
 * (`file:///<id>/<相対パス>`)・タブ転送や LSP の登録・ヘッダーのスロットのキーになっていて、
 * どれも画面全体で 1 つの表を引く。別々の worktree のタイルが同じ画面に並ぶので、別の worktree の同じ相対パスの
 * ファイルが「id が同じなら同じモデル」になり、片方の保存がもう片方の内容で上書きする。
 * 以前の 8 桁 (32 ビット) でも衝突はまず起きないが、起きたときの結果が重いので桁を足してある。
 * 保存済みの短い id はそのまま使い続ける (長さに意味は無い)。
 */
export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

export function equalSizes(n: number): number[] {
  return Array.from({ length: n }, () => 100 / n);
}

export function renormalized(sizes: number[]): number[] {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return equalSizes(sizes.length);
  return sizes.map((s) => (s / total) * 100);
}

/** All leaves in stable tree order. */
export function leavesOf<L extends LeafBase>(node: NodeOf<L> | null): L[] {
  if (!node) return [];
  if (node.type === 'leaf') return [node];
  return node.children.flatMap((c) => leavesOf(c));
}

export function findLeafOf<L extends LeafBase>(node: NodeOf<L> | null, leafId: string): L | null {
  return leavesOf(node).find((l) => l.id === leafId) ?? null;
}

export function updateLeafOf<L extends LeafBase>(
  root: NodeOf<L>,
  leafId: string,
  patch: (leaf: L) => L,
): NodeOf<L> {
  const rec = (node: NodeOf<L>): NodeOf<L> => {
    if (node.type === 'leaf') return node.id === leafId ? patch(node) : node;
    return { ...node, children: node.children.map(rec) };
  };
  return rec(root);
}

/**
 * Insert `leaf` beside the leaf `targetLeafId` in direction `dir`: if the
 * target's parent already splits in `dir`, the leaf is inserted as a sibling
 * (taking half of the target's share); otherwise the target is wrapped into a
 * new 50/50 split. Returns the tree unchanged when the target is missing.
 *
 * `leaf` may be a whole subtree; the caller normalizes afterwards if it could
 * nest a same-direction split.
 */
export function insertBesideLeaf<L extends LeafBase>(
  root: NodeOf<L>,
  targetLeafId: string,
  dir: SplitDir,
  before: boolean,
  leaf: NodeOf<L>,
  makeSplitId: () => string = newId,
): NodeOf<L> {
  const rec = (node: NodeOf<L>): NodeOf<L> => {
    if (node.type === 'leaf') {
      if (node.id !== targetLeafId) return node;
      const children: NodeOf<L>[] = before ? [leaf, node] : [node, leaf];
      return { type: 'split', id: makeSplitId(), dir, sizes: [50, 50], children };
    }
    const idx = node.children.findIndex((c) => c.type === 'leaf' && c.id === targetLeafId);
    if (idx >= 0 && node.dir === dir) {
      const children = [...node.children];
      const sizes = [...node.sizes];
      const half = (sizes[idx] ?? 100 / node.children.length) / 2;
      sizes[idx] = half;
      const at = before ? idx : idx + 1;
      children.splice(at, 0, leaf);
      sizes.splice(at, 0, half);
      return { ...node, children, sizes };
    }
    return { ...node, children: node.children.map(rec) };
  };
  return rec(root);
}

/** Remove a leaf; collapses now-single-child splits. Returns null when empty. */
export function removeLeafOf<L extends LeafBase>(
  root: NodeOf<L>,
  leafId: string,
): NodeOf<L> | null {
  const rec = (node: NodeOf<L>): NodeOf<L> | null => {
    if (node.type === 'leaf') return node.id === leafId ? null : node;
    const children: NodeOf<L>[] = [];
    const sizes: number[] = [];
    node.children.forEach((c, i) => {
      const r = rec(c);
      if (r) {
        children.push(r);
        sizes.push(node.sizes[i] ?? 100 / node.children.length);
      }
    });
    if (children.length === 0) return null;
    if (children.length === 1) return children[0];
    return { ...node, children, sizes: renormalized(sizes) };
  };
  return rec(root);
}

export function setSizesOf<L extends LeafBase>(
  root: NodeOf<L>,
  splitId: string,
  sizes: number[],
): NodeOf<L> {
  const rec = (node: NodeOf<L>): NodeOf<L> => {
    if (node.type === 'leaf') return node;
    if (node.id === splitId && sizes.length === node.children.length) {
      return { ...node, sizes: [...sizes] };
    }
    return { ...node, children: node.children.map(rec) };
  };
  return rec(root);
}

/** Collapse single-child splits and merge same-direction nesting. */
export function normalizeOf<L extends LeafBase>(node: NodeOf<L> | null): NodeOf<L> | null {
  if (!node || node.type === 'leaf') return node;
  const children: NodeOf<L>[] = [];
  const sizes: number[] = [];
  node.children.forEach((c, i) => {
    const n = normalizeOf(c);
    if (!n) return;
    const slot = node.sizes[i] ?? 100 / node.children.length;
    if (n.type === 'split' && n.dir === node.dir) {
      n.children.forEach((gc, j) => {
        children.push(gc);
        sizes.push(((n.sizes[j] ?? 100 / n.children.length) * slot) / 100);
      });
    } else {
      children.push(n);
      sizes.push(slot);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return { ...node, children, sizes: renormalized(sizes) };
}

/**
 * Give every split's children an equal share.
 *
 * ⚠ **split の id を振り直して返す**。両ジオメトリ層 (TileGrid / SplitTreeView) は
 * Group を `${node.id}:${childIds}` でキーしており、SplitPanel は defaultSize を
 * マウント時に凍結する (SplitPanel.tsx の理由を参照)。したがって sizes だけ書き換えても
 * 画面には反映されない — id を変えて Group を再マウントさせるのが、専用の epoch state を
 * 持たずに「プログラム的なサイズ変更」を効かせる唯一の経路。leaf の id は変えないので、
 * leaf.id でキーされたコンテンツのポータルは remount されない。
 */
export function equalizeSizesOf<L extends LeafBase>(node: NodeOf<L>): NodeOf<L> {
  if (node.type === 'leaf') return node;
  return {
    ...node,
    id: newId(),
    sizes: equalSizes(node.children.length),
    children: node.children.map(equalizeSizesOf),
  };
}
