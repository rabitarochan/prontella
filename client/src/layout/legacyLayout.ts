// 以前の版が worktree ごとに保存していたタイル一式を、いまの形 (タイル 1 枚 = worktree 1 つ、
// 常に見せておきたいものはタイルのペインへ) に寄せる。純関数。
//
// 以前は worktree を開くと「ファイルのタイル + ターミナルのタイル」のように、その worktree
// 専用のタイルが何枚も並んでいた。そのまま引き継ぐと、worktree を 1 つ開くたびにタイルが
// 何枚も増える。かといって 1 枚目だけを残すと、ほかのタイルにあったターミナルやエージェント、
// 開いていたファイルが行き場を失う。
//
// そこで **失うものが無いタイルだけ**を、主になるタイルのペインへ畳む:
//
//   畳めるタイル = ターミナル / エージェント / CLI のビューを出していて、ファイルタブを
//                 1 枚も持っていない (本体にも、そのタイル自身のペインにも)
//   → 持っていたセッションを主タイルのペインへ移し、タイルは外す
//       ターミナル / CLI のビューだったもの → 下ペイン
//       エージェントのビューだったもの     → 右ペイン
//
// それ以外のタイル (ファイル / Git / デバッグのビュー、ファイルタブを持つもの) は残す。
// 主タイルは、木の順で最初のファイルビューのタイル (無ければ先頭のタイル)。
//
// 既定の並び (ファイル上 / ターミナル下) だった worktree は、ファイルのタイル 1 枚 +
// 下ペインにターミナル、になる。見た目はほぼ同じで、タイルは 1 枚。

import {
  leaves,
  normalize,
  PANE_SIDES,
  paneSessionIds,
  removeLeaf,
  restoreAll,
  updateLeaf,
  type LeafNode,
  type PaneSide,
  type TileNode,
} from './tileTree';

/** 畳んだタイルのセッションを入れるペイン (そのタイルが出していたビューで決める)。 */
function paneFor(leaf: LeafNode): PaneSide | null {
  if (leaf.view === 'term' || leaf.view === 'cli') return 'bottom';
  if (leaf.view === 'chat') return 'right';
  return null;
}

/**
 * @param hasFileTabs その id (タイルかペイン) の保存スライスに、開いているファイルタブがあるか。
 */
export function foldLegacyLayout(root: TileNode, hasFileTabs: (sliceId: string) => boolean): TileNode {
  const all = leaves(root);
  const keeper = all.find((l) => l.view === 'files') ?? all[0];

  let out: TileNode = root;
  for (const leaf of all) {
    if (leaf.id === keeper.id) continue;
    const side = paneFor(leaf);
    if (!side) continue;
    const sliceIds = [leaf.id, ...PANE_SIDES.map((s) => leaf.panes[s].id)];
    if (sliceIds.some(hasFileTabs)) continue;

    const moved = [...leaf.sessions, ...paneSessionIds(leaf)];
    const cli = new Set(PANE_SIDES.flatMap((s) => leaf.panes[s].cliViews));
    const without = removeLeaf(out, leaf.id);
    if (!without) continue; // 主タイルは別にあるので起きないが、型の上で
    out = moved.length === 0
      ? without
      : updateLeaf(without, keeper.id, (k) => {
          const pane = k.panes[side];
          return {
            ...k,
            panes: {
              ...k.panes,
              [side]: {
                ...pane,
                // 中身が入ったので開いておく (以前はタイルとして見えていたもの)
                open: true,
                sessions: [...pane.sessions, ...moved.filter((id) => !pane.sessions.includes(id))],
                cliViews: [...pane.cliViews, ...moved.filter((id) => cli.has(id) && !pane.cliViews.includes(id))],
              },
            },
          };
        });
  }
  // 外したのが「開いていた最後のタイル」だと、残りが全部畳まれた (ヘッダーだけの) 状態に
  // なる。タイルの操作はこの状態を作らない決まりなので、全部開き直す
  if (leaves(out).every((l) => l.minimized)) out = restoreAll(out);
  return normalize(out) ?? out;
}
