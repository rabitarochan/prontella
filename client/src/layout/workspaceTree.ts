// 並べて開いている worktree 画面の配置。純データ + 純関数 (React なし)。
//
// タイルの木 (tileTree.ts) の 1 段外側にある、同じ形の分割の木: leaf 1 つが worktree 画面
// 1 つ (WorktreeView = ヘッダー + タイルグリッド一式)。左の一覧で worktree をクリックすると
// ここへ足され、ドラッグすると落とした場所へ入る。構造の操作は splitTree.ts の共通部品。
//
// 不変条件: **同じ worktree は 1 か所にしか並ばない**。worktree 画面の状態 (レイアウト・
// 開いているファイル・Monaco のモデル・転送や LSP の登録) はどれも worktree のパスか
// タイルの id をキーに 1 つしか無く、2 つの画面が同じキーを使うと片方を閉じたときに
// もう片方の登録やモデルまで消える。操作関数は全部この条件を保ち、sanitize は破れた
// 保存データから重複を落とす。
//
// どの画面にフォーカスがあるかはここでは持たない (store の `selected`)。

import {
  equalSizes,
  insertBesideLeaf,
  leavesOf,
  newId,
  normalizeOf,
  removeLeafOf,
  renormalized,
  setSizesOf,
  updateLeafOf,
  type NodeOf,
} from './splitTree';

/** worktree の指し方 (store の Selection と同じ形)。 */
export interface WorktreeRef {
  repoId: string;
  worktreePath: string;
}

export interface WorkspaceLeaf extends WorktreeRef {
  type: 'leaf';
  /** 配置の木の中での id (分割パネルのキー)。画面の中身のキーは worktreePath。 */
  id: string;
}

export type WorkspaceNode = NodeOf<WorkspaceLeaf>;

/** 落とす場所: 上下左右 = その画面の隣へ分割して入れる / center = その画面と入れ替える。 */
export type WorkspaceDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';

function makeLeaf(ref: WorktreeRef): WorkspaceLeaf {
  return { type: 'leaf', id: newId(), repoId: ref.repoId, worktreePath: ref.worktreePath };
}

/** 並んでいる画面を、木の順 (左 → 右、上 → 下) で返す。 */
export function workspaceLeaves(root: WorkspaceNode | null): WorkspaceLeaf[] {
  return leavesOf<WorkspaceLeaf>(root);
}

export function findWorkspaceLeaf(root: WorkspaceNode | null, worktreePath: string): WorkspaceLeaf | null {
  return workspaceLeaves(root).find((l) => l.worktreePath === worktreePath) ?? null;
}

/**
 * worktree 画面を開く (一覧のクリック)。既に並んでいれば何もしない (同じ参照を返す) —
 * その画面へフォーカスを移すのは呼び出し側。まだ無ければ `besidePath` の画面の右隣へ、
 * それが無ければ末尾の画面の右隣へ並べる。
 */
export function openWorktree(
  root: WorkspaceNode | null,
  ref: WorktreeRef,
  besidePath: string | null,
): WorkspaceNode {
  if (!root) return makeLeaf(ref);
  if (findWorkspaceLeaf(root, ref.worktreePath)) return root;
  const all = workspaceLeaves(root);
  const target = all.find((l) => l.worktreePath === besidePath) ?? all[all.length - 1];
  return insertBesideLeaf<WorkspaceLeaf>(root, target.id, 'row', false, makeLeaf(ref));
}

/**
 * worktree を、並んでいる画面 `targetPath` の上へ落とす (一覧や画面ヘッダーからのドラッグ)。
 *
 * 落とした worktree が | 上下左右                      | center
 * --------------------+-------------------------------+--------------------------------
 * まだ並んでいない    | target の隣へ分割して入れる   | target と入れ替わる (target は閉じる)
 * 既に並んでいる      | 今の場所から target の隣へ移す | target と場所を交換する
 * target 自身         | 何もしない                    | 何もしない
 *
 * target が並んでいなければ、末尾へ開くのと同じ。
 */
export function dropWorktree(
  root: WorkspaceNode | null,
  ref: WorktreeRef,
  targetPath: string,
  zone: WorkspaceDropZone,
): WorkspaceNode {
  const target = findWorkspaceLeaf(root, targetPath);
  if (!root || !target) return openWorktree(root, ref, null);
  if (target.worktreePath === ref.worktreePath) return root;
  const existing = findWorkspaceLeaf(root, ref.worktreePath);

  if (zone === 'center') {
    if (!existing) return updateLeafOf<WorkspaceLeaf>(root, target.id, () => makeLeaf(ref));
    const swap = (node: WorkspaceNode): WorkspaceNode => {
      if (node.type === 'leaf') return node.id === existing.id ? target : node.id === target.id ? existing : node;
      return { ...node, children: node.children.map(swap) };
    };
    return swap(root);
  }

  const dir = zone === 'left' || zone === 'right' ? 'row' : 'column';
  const before = zone === 'left' || zone === 'top';
  // 移すときは、いったん外してから入れ直す。外しても target は残る (別の leaf)。
  const base = existing ? (removeLeafOf<WorkspaceLeaf>(root, existing.id) ?? root) : root;
  return insertBesideLeaf<WorkspaceLeaf>(base, target.id, dir, before, existing ?? makeLeaf(ref));
}

/** 画面を閉じる。並んでいなければ同じ参照、最後の 1 つを閉じたら null。 */
export function closeWorktree(root: WorkspaceNode | null, worktreePath: string): WorkspaceNode | null {
  const leaf = findWorkspaceLeaf(root, worktreePath);
  if (!root || !leaf) return root;
  return removeLeafOf<WorkspaceLeaf>(root, leaf.id);
}

/** 閉じたあとにフォーカスを移す先: 木の順で直前の画面、先頭を閉じるなら直後。ほかに無ければ null。 */
export function neighborOfWorktree(root: WorkspaceNode | null, worktreePath: string): WorkspaceLeaf | null {
  const all = workspaceLeaves(root);
  const idx = all.findIndex((l) => l.worktreePath === worktreePath);
  if (idx === -1) return null;
  return all[idx - 1] ?? all[idx + 1] ?? null;
}

/** `alive` が偽を返した画面を外す。外すものが無ければ同じ参照を返す。 */
export function pruneWorkspace(
  root: WorkspaceNode | null,
  alive: (leaf: WorkspaceLeaf) => boolean,
): WorkspaceNode | null {
  let out = root;
  for (const leaf of workspaceLeaves(root)) {
    if (out && !alive(leaf)) out = removeLeafOf<WorkspaceLeaf>(out, leaf.id);
  }
  return out;
}

export function setWorkspaceSizes(root: WorkspaceNode, splitId: string, sizes: number[]): WorkspaceNode {
  return setSizesOf<WorkspaceLeaf>(root, splitId, sizes);
}

/** localStorage から読んだ配置の検証。壊れていれば null (= 何も並んでいない)。 */
export function sanitizeWorkspace(value: unknown): WorkspaceNode | null {
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  const uniqueId = (raw: unknown): string => {
    let id = typeof raw === 'string' && raw !== '' ? raw : newId();
    while (seenIds.has(id)) id = newId();
    seenIds.add(id);
    return id;
  };

  const rec = (n: unknown): WorkspaceNode | null => {
    if (typeof n !== 'object' || n === null) return null;
    const node = n as {
      type?: unknown;
      id?: unknown;
      repoId?: unknown;
      worktreePath?: unknown;
      dir?: unknown;
      sizes?: unknown;
      children?: unknown;
    };
    if (node.type === 'leaf') {
      if (typeof node.repoId !== 'string' || node.repoId === '') return null;
      if (typeof node.worktreePath !== 'string' || node.worktreePath === '') return null;
      // 同じ worktree は 1 か所だけ (先に出てきたものが残る)
      if (seenPaths.has(node.worktreePath)) return null;
      seenPaths.add(node.worktreePath);
      return { type: 'leaf', id: uniqueId(node.id), repoId: node.repoId, worktreePath: node.worktreePath };
    }
    if (node.type === 'split') {
      if (!Array.isArray(node.children)) return null;
      const rawSizes = Array.isArray(node.sizes) ? node.sizes : [];
      const children: WorkspaceNode[] = [];
      const sizes: number[] = [];
      node.children.forEach((c, i) => {
        const child = rec(c);
        if (!child) return;
        children.push(child);
        const s = rawSizes[i];
        sizes.push(typeof s === 'number' && s >= 0 ? s : Number.NaN);
      });
      if (children.length === 0) return null;
      return {
        type: 'split',
        id: uniqueId(node.id),
        dir: node.dir === 'column' ? 'column' : 'row',
        // 子を 1 つでも落とした / 値が壊れていたら等分にする (比率の根拠が無い)
        sizes:
          children.length === node.children.length && sizes.every((s) => Number.isFinite(s))
            ? renormalized(sizes)
            : equalSizes(children.length),
        children,
      };
    }
    return null;
  };

  return normalizeOf<WorkspaceLeaf>(rec(value));
}
