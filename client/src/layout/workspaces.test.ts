import { describe, expect, it } from 'vitest';
import type { DropZone } from './dropZones';
import { defaultPanes, leaves, moveSessionTo, type LeafNode, type TileNode, type TileOwner } from './tileTree';
import {
  activateWorkspace,
  activeWorkspace,
  addWorkspace,
  adoptAll,
  allLeaves,
  claimSession,
  closeLeaf,
  closeLeavesWhere,
  detachLeavesWhere,
  dropWorktree,
  emptyDoc,
  focusedLeaf,
  focusedOwner,
  focusLeaf,
  migrateLegacy,
  moveWorkspace,
  openWorktree,
  ownedSessionIds,
  pruneAll,
  removeWorkspace,
  renameWorkspace,
  revealSession,
  revealWorktree,
  sanitizeDoc,
  setShown,
  sliceIdsByRoot,
  switchToWorktree,
  updateTree,
  type WorkspacesDoc,
} from './workspaces';

const owner = (name: string): TileOwner => ({ repoId: `repo-${name}`, root: `/wt/${name}` });
const A = owner('a');
const B = owner('b');
const C = owner('c');

function leaf(id: string, o: TileOwner, view: LeafNode['view'] = 'files', sessions: string[] = []): LeafNode {
  return { type: 'leaf', id, ...o, view, sessions, activeSession: sessions[0] ?? null, panes: defaultPanes() };
}
const split = (dir: 'row' | 'column', ...children: TileNode[]): TileNode => ({
  type: 'split',
  id: `s-${children.map((c) => c.id).join('')}`,
  dir,
  sizes: children.map(() => 100 / children.length),
  children,
});

/** ワークスペースの木の形。タイルは持ち主の worktree 名 (同じ worktree が複数あれば同じ名前が並ぶ)。 */
function shape(node: TileNode | null): string {
  if (!node) return '∅';
  if (node.type === 'leaf') return node.root.replace('/wt/', '');
  const inner = node.children.map(shape).join(' ');
  return node.dir === 'row' ? `[${inner}]` : `{${inner}}`;
}

/** 文書の見た目: 各ワークスペースの `名前:形`、表示中のものに `*`、フォーカスのある worktree。 */
function view(doc: WorkspacesDoc) {
  return {
    tabs: doc.workspaces.map((w) => `${w.id === doc.activeId ? '*' : ''}${w.name}:${shape(w.root)}`),
    focus: focusedOwner(doc)?.root.replace('/wt/', '') ?? null,
    shown: doc.shown,
  };
}

/** 持ち主を並べて開いた文書を作る (全部 1 枚目のワークスペースへ)。 */
function opened(...owners: TileOwner[]): WorkspacesDoc {
  return owners.reduce((doc, o) => openWorktree(doc, o), emptyDoc());
}

/** 不変条件: id は全ワークスペースを通して一意、セッションの持ち主は 1 か所、ワークスペースは 1 つ以上。 */
function expectValid(doc: WorkspacesDoc) {
  expect(doc.workspaces.length).toBeGreaterThanOrEqual(1);
  expect(doc.workspaces.some((w) => w.id === doc.activeId)).toBe(true);
  const ids = [
    ...doc.workspaces.map((w) => w.id),
    ...allLeaves(doc).flatMap((l) => [l.id, l.panes.right.id, l.panes.bottom.id]),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  const sessions = allLeaves(doc).flatMap((l) => [...l.sessions, ...l.panes.right.sessions, ...l.panes.bottom.sessions]);
  expect(new Set(sessions).size).toBe(sessions.length);
}

describe('最初の状態', () => {
  it('空のワークスペースが 1 つあり、表示はデッキ', () => {
    expect(view(emptyDoc())).toEqual({ tabs: ['*1:∅'], focus: null, shown: false });
  });
});

describe('ワークスペースの出し入れ', () => {
  it('足すと末尾に入り、そこへ切り替わる。名前は空いている最小の番号', () => {
    let doc = addWorkspace(addWorkspace(emptyDoc()));
    expect(view(doc).tabs).toEqual(['1:∅', '2:∅', '*3:∅']);
    doc = removeWorkspace(doc, doc.workspaces[1].id); // 2 を閉じる
    doc = addWorkspace(doc);
    expect(view(doc).tabs).toEqual(['1:∅', '3:∅', '*2:∅']);
    expect(doc.shown).toBe(true);
    expectValid(doc);
  });

  // 真理値表: 閉じる位置 × それが表示中か
  it.each<[number, number, string[]]>([
    // [表示中の位置, 閉じる位置, 結果]
    [1, 1, ['*1:∅', '3:∅']], // 表示中 (途中) を閉じる → 直前へ
    [0, 0, ['*2:∅', '3:∅']], // 表示中 (先頭) を閉じる → 直後へ
    [2, 2, ['1:∅', '*2:∅']], // 表示中 (末尾) を閉じる → 直前へ
    [0, 2, ['*1:∅', '2:∅']], // 裏のものを閉じる → 表示は動かない
    [2, 0, ['2:∅', '*3:∅']],
  ])('表示中が %i 番目のとき %i 番目を閉じる → %j', (active, target, expected) => {
    let doc = addWorkspace(addWorkspace(emptyDoc()));
    doc = activateWorkspace(doc, doc.workspaces[active].id);
    doc = removeWorkspace(doc, doc.workspaces[target].id);
    expect(view(doc).tabs).toEqual(expected);
    expectValid(doc);
  });

  it('最後の 1 つは閉じずに空にする (ワークスペースは必ず 1 つある)', () => {
    const doc = opened(A, B);
    const out = removeWorkspace(doc, doc.activeId);
    expect(view(out).tabs).toEqual(['*1:∅']);
    expect(out.workspaces[0].id).toBe(doc.workspaces[0].id);
    // 既に空なら同じ参照
    expect(removeWorkspace(out, out.activeId)).toBe(out);
  });

  it('無い id を閉じても、切り替えても、何も変わらない', () => {
    const doc = addWorkspace(emptyDoc());
    expect(removeWorkspace(doc, 'gone')).toBe(doc);
    expect(activateWorkspace(doc, 'gone')).toBe(doc);
  });

  it('名前は前後の空白を落として付け替える。空にはできない', () => {
    const doc = emptyDoc();
    const id = doc.activeId;
    expect(renameWorkspace(doc, id, '  front  ').workspaces[0].name).toBe('front');
    expect(renameWorkspace(doc, id, '   ')).toBe(doc);
    expect(renameWorkspace(doc, id, '1')).toBe(doc);
  });

  it('切り替えると、デッキ等からワークスペースの表示へ戻る', () => {
    const doc = setShown(addWorkspace(emptyDoc()), false);
    const out = activateWorkspace(doc, doc.workspaces[0].id);
    expect(view(out)).toMatchObject({ tabs: ['*1:∅', '2:∅'], shown: true });
    // 既にそこを表示中なら同じ参照
    expect(activateWorkspace(out, out.activeId)).toBe(out);
  });
});

describe('moveWorkspace (タブの並べ替え)', () => {
  /** 1 / 2 / 3 の 3 つ (1 に a が開いている。表示中は 3)。 */
  const three = () => addWorkspace(addWorkspace(opened(A)));
  const id = (doc: WorkspacesDoc, name: string) => doc.workspaces.find((w) => w.name === name)!.id;
  const names = (doc: WorkspacesDoc) => doc.workspaces.map((w) => w.name).join(' ');

  it('落とし先のタブの前 / 後ろへ動かす。表示中のワークスペースも中身も変わらない', () => {
    const doc = three();
    const toFront = moveWorkspace(doc, id(doc, '3'), id(doc, '1'), true);
    expect(view(toFront).tabs).toEqual(['*3:∅', '1:a', '2:∅']);
    expect(names(moveWorkspace(doc, id(doc, '1'), id(doc, '3'), false))).toBe('2 3 1');
    expect(names(moveWorkspace(doc, id(doc, '1'), id(doc, '3'), true))).toBe('2 1 3');
    expect(names(moveWorkspace(doc, id(doc, '3'), id(doc, '1'), false))).toBe('1 3 2');
    expectValid(toFront);
  });

  it('並びが変わらない動かし方 (自分の上・隣のタブの手前側) と、知らない id は何もしない', () => {
    const doc = three();
    expect(moveWorkspace(doc, id(doc, '2'), id(doc, '2'), true)).toBe(doc);
    expect(moveWorkspace(doc, id(doc, '2'), id(doc, '3'), true)).toBe(doc); // 3 の前 = いまの場所
    expect(moveWorkspace(doc, id(doc, '2'), id(doc, '1'), false)).toBe(doc); // 1 の後ろ = いまの場所
    expect(moveWorkspace(doc, 'nope', id(doc, '1'), true)).toBe(doc);
    expect(moveWorkspace(doc, id(doc, '1'), 'nope', true)).toBe(doc);
  });
});

describe('openWorktree (一覧のクリック)', () => {
  it('まだ無い worktree は、フォーカスのあるタイルの右隣に 1 枚並び、フォーカスを受ける', () => {
    let doc = openWorktree(emptyDoc(), A);
    expect(view(doc)).toEqual({ tabs: ['*1:a'], focus: 'a', shown: true });
    doc = openWorktree(doc, B);
    doc = openWorktree(doc, A); // フォーカスを a へ戻す
    doc = openWorktree(doc, C); // a の右隣に入る
    expect(view(doc)).toEqual({ tabs: ['*1:[a c b]'], focus: 'c', shown: true });
    expect(leaves(activeWorkspace(doc).root).map((l) => l.view)).toEqual(['files', 'files', 'files']);
    expectValid(doc);
  });

  it('足したタイルの行は等分に分け直す (足すたびに細くならない)。別の向きの親の比率は保つ', () => {
    const sizesOf = (node: TileNode | null) => (node?.type === 'split' ? node.sizes.map((s) => Math.round(s)) : []);
    let doc = opened(A, B, C);
    expect(sizesOf(activeWorkspace(doc).root)).toEqual([33, 33, 33]);
    doc = openWorktree(doc, owner('d'));
    expect(sizesOf(activeWorkspace(doc).root)).toEqual([25, 25, 25, 25]);

    // 縦に 70/30 で積んだ上のタイルの隣へ足す → 上の行だけが 50/50 になり、縦の 70/30 は残る
    const stacked: TileNode = {
      type: 'split',
      id: 'stacked',
      dir: 'column',
      sizes: [70, 30],
      children: [leaf('a1', A), leaf('b1', B)],
    };
    const base = emptyDoc();
    const withTree = focusLeaf(setShown(updateTree(base, base.activeId, () => stacked), true), base.activeId, 'a1');
    const root = activeWorkspace(openWorktree(withTree, C)).root;
    expect(shape(root)).toBe('{[a c] b}');
    expect(sizesOf(root)).toEqual([70, 30]);
    expect(sizesOf(root?.type === 'split' ? root.children[0] : null)).toEqual([50, 50]);
  });

  it('既にタイルがある worktree は、タイルを足さずにフォーカスだけ移す', () => {
    const doc = opened(A, B);
    const out = openWorktree(doc, A);
    expect(view(out)).toEqual({ tabs: ['*1:[a b]'], focus: 'a', shown: true });
    expect(activeWorkspace(out).root).toBe(activeWorkspace(doc).root);
  });

  it('同じ worktree のタイルが複数あるとき: フォーカスがその 1 枚にあれば動かさず、無ければ先頭へ', () => {
    const tree = split('row', leaf('a1', A), leaf('b1', B), leaf('a2', A));
    const base = emptyDoc();
    const ws = base.activeId;
    const doc = setShown(updateTree(base, ws, () => tree), true);
    const onA2 = focusLeaf(doc, ws, 'a2');
    expect(focusedLeaf(activeWorkspace(openWorktree(onA2, A)))?.id).toBe('a2');
    const onB = focusLeaf(doc, ws, 'b1');
    expect(focusedLeaf(activeWorkspace(openWorktree(onB, A)))?.id).toBe('a1');
  });

  it('何も変わらないときは同じ参照 (同じ worktree を続けて選んだ)', () => {
    const doc = opened(A);
    expect(openWorktree(doc, A)).toBe(doc);
  });

  it('デッキ等を出していても、開くとワークスペースの表示へ戻る', () => {
    const doc = setShown(opened(A, B), false);
    expect(focusedOwner(doc)).toBeNull();
    expect(view(openWorktree(doc, A))).toEqual({ tabs: ['*1:[a b]'], focus: 'a', shown: true });
  });

  it('開くのは表示中のワークスペースだけ。裏のワークスペースに同じ worktree があっても、こちらに足す', () => {
    let doc = opened(A);
    doc = addWorkspace(doc);
    doc = openWorktree(doc, A);
    expect(view(doc).tabs).toEqual(['1:a', '*2:a']);
    expectValid(doc);
  });

  it('タイル一式を入れたときも、まとまりを 1 つぶんとして行を等分にする (中の比率は保つ)', () => {
    const sizesOf = (node: TileNode | null) => (node?.type === 'split' ? node.sizes.map((s) => Math.round(s)) : []);
    // 縦に 62/38 で積んだ一式を、[a b] の行へ入れる → 行は 3 等分、一式の中は 62/38 のまま
    const saved: TileNode = {
      type: 'split',
      id: 'saved',
      dir: 'column',
      sizes: [62, 38],
      children: [leaf('c1', C), leaf('c2', C, 'git')],
    };
    const root = activeWorkspace(openWorktree(opened(A, B), C, saved)).root;
    expect(shape(root)).toBe('[a b {c c}]');
    expect(sizesOf(root)).toEqual([33, 33, 33]);
    expect(sizesOf(root?.type === 'split' ? root.children[2] : null)).toEqual([62, 38]);

    // 一式が行と同じ向き (横並び) なら 1 段にまとまり、それぞれが 1 つぶんになる
    const flat: TileNode = { ...saved, dir: 'row' };
    const merged = activeWorkspace(openWorktree(opened(A, B), C, flat)).root;
    expect(shape(merged)).toBe('[a b c c]');
    expect(sizesOf(merged)).toEqual([25, 25, 25, 25]);
  });

  it('タイル一式を渡すと、新しいタイルの代わりにそれが入る (以前の保存データの引き継ぎ)', () => {
    const saved = split('column', leaf('old1', B), leaf('old2', B, 'git'));
    const doc = openWorktree(opened(A), B, saved);
    expect(view(doc)).toEqual({ tabs: ['*1:[a {b b}]'], focus: 'b', shown: true });
    expect(focusedLeaf(activeWorkspace(doc))?.id).toBe('old1');
    // 既にタイルがあるなら、渡されたものは使わない
    const again = openWorktree(doc, B, split('row', leaf('x1', B), leaf('x2', B)));
    expect(view(again).tabs).toEqual(['*1:[a {b b}]']);
  });
});

describe('switchToWorktree (一覧のクリックを「切り替え」にしているとき)', () => {
  it('何も開いていなければ、空のワークスペースをその worktree の画面にする (足さない)', () => {
    const doc = switchToWorktree(emptyDoc(), A, 'repo / a');
    expect(view(doc)).toEqual({ tabs: ['*repo / a:a'], focus: 'a', shown: true });
    expectValid(doc);
  });

  it('worktree ごとに専用のワークスペースができ、押し直すとそこへ切り替わる (増えない)', () => {
    let doc = switchToWorktree(emptyDoc(), A, 'repo / a');
    doc = switchToWorktree(doc, B, 'repo / b');
    expect(view(doc)).toEqual({ tabs: ['repo / a:a', '*repo / b:b'], focus: 'b', shown: true });
    doc = switchToWorktree(doc, A, 'repo / a');
    expect(view(doc)).toEqual({ tabs: ['*repo / a:a', 'repo / b:b'], focus: 'a', shown: true });
    // 表示中の worktree を押し直しても、何も変わらない
    expect(switchToWorktree(doc, A, 'repo / a')).toBe(doc);
    expectValid(doc);
  });

  it('デッキなどを出していても、その worktree の画面へ戻る', () => {
    const away = setShown(switchToWorktree(emptyDoc(), A, 'repo / a'), false);
    expect(view(switchToWorktree(away, A, 'repo / a'))).toEqual({ tabs: ['*repo / a:a'], focus: 'a', shown: true });
  });

  it('ほかの worktree と並んでいる所にしか無ければ、そこへ切り替える (専用のものを足さない)', () => {
    // 1: [a b] (並べて作った) / 2: c
    const doc = switchToWorktree(opened(A, B), C, 'repo / c');
    expect(view(doc).tabs).toEqual(['1:[a b]', '*repo / c:c']);
    const back = switchToWorktree(doc, A, 'repo / a');
    expect(view(back)).toEqual({ tabs: ['*1:[a b]', 'repo / c:c'], focus: 'a', shown: true });
  });

  it('その worktree だけのワークスペースと、並んでいる所の両方にあれば、だけのほうへ', () => {
    // 1: [a b] / 2: a だけ / 3: 空 (表示中)
    let doc = addWorkspace(opened(A, B));
    doc = addWorkspace(openWorktree(doc, A));
    expect(view(doc).tabs).toEqual(['1:[a b]', '2:a', '*3:∅']);
    expect(view(switchToWorktree(doc, A, 'repo / a')).tabs).toEqual(['1:[a b]', '*2:a', '3:∅']);
  });

  it('空のワークスペースを使うとき、付け替えてある名前は上書きしない。名前を渡さなければ連番のまま', () => {
    const base = emptyDoc();
    const renamed = renameWorkspace(base, base.workspaces[0].id, '作業用');
    expect(view(switchToWorktree(renamed, A, 'repo / a')).tabs).toEqual(['*作業用:a']);
    expect(view(switchToWorktree(emptyDoc(), A)).tabs).toEqual(['*1:a']);
    expect(view(switchToWorktree(opened(A), B)).tabs).toEqual(['1:a', '*2:b']);
  });

  it('取っておいたタイルを渡すと、新しい画面にはそれが入る (既にある worktree には使わない)', () => {
    const kept = leaf('kept', B, 'git');
    const doc = switchToWorktree(opened(A), B, 'repo / b', kept);
    expect(leaves(activeWorkspace(doc).root).map((l) => l.id)).toEqual(['kept']);
    const again = switchToWorktree(doc, A, 'repo / a', leaf('unused', A));
    expect(allLeaves(again).some((l) => l.id === 'unused')).toBe(false);
  });
});

describe('dropWorktree (一覧からドラッグして落とす)', () => {
  const base = () => {
    const doc = opened(A, B);
    const [a, b] = leaves(activeWorkspace(doc).root);
    return { doc, ws: doc.activeId, a: a.id, b: b.id };
  };

  it.each<[DropZone, string]>([
    ['left', '[c a b]'],
    ['right', '[a c b]'],
    ['top', '[{c a} b]'],
    ['bottom', '[{a c} b]'],
    ['center', '[a c b]'], // 置き換えない。右隣へ足す
  ])('a の %s へ落とす → %s', (zone, expected) => {
    const { doc, ws, a } = base();
    const out = dropWorktree(doc, ws, C, a, zone);
    expect(view(out)).toEqual({ tabs: [`*1:${expected}`], focus: 'c', shown: true });
    expectValid(out);
  });

  it('その worktree のタイルが既にあっても、新しいタイルを足す (同じ worktree を 2 枚並べる入口)', () => {
    const { doc, ws, b } = base();
    const out = dropWorktree(doc, ws, A, b, 'right');
    expect(view(out).tabs).toEqual(['*1:[a b a]']);
    // フォーカスは足したほうのタイル
    expect(focusedLeaf(activeWorkspace(out))?.id).toBe(leaves(activeWorkspace(out).root)[2].id);
    expectValid(out);
  });

  it('落とす先のタイルが無ければ、どの zone でも末尾へ。空のワークスペースなら最初の 1 枚になる', () => {
    const { doc, ws } = base();
    for (const zone of ['left', 'right', 'top', 'bottom', 'center'] as const) {
      expect(view(dropWorktree(doc, ws, C, 'gone', zone)).tabs).toEqual(['*1:[a b c]']);
      expect(view(dropWorktree(doc, ws, C, null, zone)).tabs).toEqual(['*1:[a b c]']);
    }
    const empty = emptyDoc();
    expect(view(dropWorktree(empty, empty.activeId, C, null, 'center'))).toEqual({ tabs: ['*1:c'], focus: 'c', shown: true });
  });

  it('無いワークスペースへは落とせない', () => {
    const { doc } = base();
    expect(dropWorktree(doc, 'gone', C, null, 'right')).toBe(doc);
  });
});

describe('closeLeaf / closeLeavesWhere', () => {
  const three = () => {
    const doc = opened(A, B, C); // 並びは [a b c]、フォーカスは c
    const ids = leaves(activeWorkspace(doc).root).map((l) => l.id);
    return { doc, ws: doc.activeId, ids };
  };

  // 真理値表: 閉じるタイル × フォーカスのあるタイル
  it.each<[number, number, string, string | null]>([
    [2, 2, '[a b]', 'b'], // フォーカス中 (末尾) → 直前へ
    [0, 0, '[b c]', 'b'], // フォーカス中 (先頭) → 直後へ
    [1, 1, '[a c]', 'a'], // フォーカス中 (途中) → 直前へ
    [0, 2, '[b c]', 'c'], // ほかのタイル → フォーカスは動かない
  ])('%i 番目を閉じる (フォーカスは %i 番目) → %s、フォーカス %s', (target, focus, expected, focusAfter) => {
    const { doc, ws, ids } = three();
    const out = closeLeaf(focusLeaf(doc, ws, ids[focus]), ws, ids[target]);
    expect(view(out)).toMatchObject({ tabs: [`*1:${expected}`], focus: focusAfter });
  });

  it('最後の 1 枚を閉じると空のワークスペースになる (ワークスペースは残る)', () => {
    const doc = opened(A);
    const out = closeLeaf(doc, doc.activeId, leaves(activeWorkspace(doc).root)[0].id);
    expect(view(out)).toEqual({ tabs: ['*1:∅'], focus: null, shown: true });
  });

  it('無いタイルを閉じても同じ参照', () => {
    const { doc, ws } = three();
    expect(closeLeaf(doc, ws, 'gone')).toBe(doc);
    expect(closeLeaf(doc, 'gone', 'x')).toBe(doc);
  });

  it('条件に合うタイルを、裏のワークスペースからも閉じる (worktree の削除)', () => {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    doc = openWorktree(openWorktree(doc, B), C);
    expect(view(doc).tabs).toEqual(['1:[a b]', '*2:[b c]']);
    const out = closeLeavesWhere(doc, (l) => l.root === B.root);
    expect(view(out).tabs).toEqual(['1:a', '*2:c']);
    expect(closeLeavesWhere(out, (l) => l.root === B.root)).toBe(out);
    expectValid(out);
  });
});

describe('detachLeavesWhere (外して取っておく)', () => {
  const ids = (node: TileNode | null | undefined) => leaves(node ?? null).map((l) => l.id);

  it('条件に合うタイルを外し、worktree ごとの木にして返す。並びの形と id はそのまま', () => {
    const tree = split('row', leaf('a1', A), split('column', leaf('b1', B), leaf('b2', B, 'git')), leaf('c1', C));
    const base = emptyDoc();
    const doc = setShown(updateTree(base, base.activeId, () => tree), true);
    const out = detachLeavesWhere(doc, (l) => l.root === B.root);
    expect(view(out.doc).tabs).toEqual(['*1:[a c]']);
    expect([...out.detached.keys()]).toEqual([B.root]);
    const kept = out.detached.get(B.root)!;
    expect(ids(kept)).toEqual(['b1', 'b2']);
    expect(kept.type === 'split' && kept.dir).toBe('column');
    expectValid(out.doc);
  });

  it('1 つのワークスペースに離れて並んでいた同じ worktree のタイルも、1 つの木にまとまる', () => {
    const tree = split('row', leaf('a1', A), leaf('b1', B), leaf('a2', A));
    const base = emptyDoc();
    const doc = updateTree(base, base.activeId, () => tree);
    const out = detachLeavesWhere(doc, (l) => l.root === A.root);
    expect(ids(out.detached.get(A.root))).toEqual(['a1', 'a2']);
    expect(view(out.doc).tabs).toEqual(['*1:b']);
  });

  it('別々のワークスペースにあった同じ worktree のタイルは、横に並べて 1 つにする', () => {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    doc = openWorktree(openWorktree(doc, B), C);
    const bIds = allLeaves(doc)
      .filter((l) => l.root === B.root)
      .map((l) => l.id);
    const out = detachLeavesWhere(doc, (l) => l.root === B.root);
    expect(view(out.doc).tabs).toEqual(['1:a', '*2:c']);
    const kept = out.detached.get(B.root)!;
    expect(ids(kept)).toEqual(bIds);
    expect(kept.type === 'split' && kept.dir).toBe('row');
  });

  it('複数の worktree を一度に外すと、worktree ごとに分かれる', () => {
    const doc = opened(A, B, C);
    const out = detachLeavesWhere(doc, (l) => l.root !== B.root);
    expect([...out.detached.keys()].sort()).toEqual([A.root, C.root]);
    expect(view(out.doc).tabs).toEqual(['*1:b']);
  });

  it('合うタイルが無ければ、文書は同じ参照で、取っておくものも無い', () => {
    const doc = opened(A, B);
    const out = detachLeavesWhere(doc, () => false);
    expect(out.doc).toBe(doc);
    expect(out.detached.size).toBe(0);
  });
});

describe('セッションの持ち主 (全ワークスペースを通して 1 か所)', () => {
  const S = (id: string, o: TileOwner, kind = 'pty') => ({ id, kind, root: o.root });

  /** 1: [a b] / *2: [b c] (b は両方にある)。 */
  function twoSpaces() {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    doc = openWorktree(openWorktree(doc, B), C);
    const term = (d: WorkspacesDoc) =>
      d.workspaces.reduce((acc, w) => updateTree(acc, w.id, (root) => root && mapView(root)), d);
    return term(doc);
  }
  // 養子縁組は term ビューか先頭のタイルへ入る。どのタイルも term にしておく
  function mapView(node: TileNode): TileNode {
    if (node.type === 'leaf') return { ...node, view: 'term' };
    return { ...node, children: node.children.map(mapView) };
  }
  const holders = (doc: WorkspacesDoc, session: string) =>
    doc.workspaces.flatMap((w) =>
      leaves(w.root)
        .filter((l) => l.sessions.includes(session))
        .map((l) => `${w.name}:${l.root.replace('/wt/', '')}`),
    );

  // 真理値表: セッションの worktree のタイルが、表 / 裏のどちらにあるか
  it.each<[string, TileOwner, string[]]>([
    ['表にも裏にもある → 表示中のワークスペースへ', B, ['2:b']],
    ['表にだけある', C, ['2:c']],
    ['裏にだけある → 裏のワークスペースへ', A, ['1:a']],
    ['どこにも無い → 据え置き', owner('zzz'), []],
  ])('%s', (_name, o, expected) => {
    const doc = twoSpaces();
    const out = adoptAll(doc, [S('new', o)]);
    expect(holders(out, 'new')).toEqual(expected);
    if (expected.length === 0) expect(out).toBe(doc);
    expectValid(out);
  });

  it('裏のワークスペースのタイルが持っているセッションを、表が横取りしない', () => {
    const doc = twoSpaces();
    // 1 のワークスペースの b に持たせてから、2 を表示したまま養子縁組をかけ直す
    const first = doc.workspaces[0];
    const bInFirst = leaves(first.root).find((l) => l.root === B.root)!;
    const held = updateTree(doc, first.id, (root) => moveSessionTo({ version: 2, root }, 's1', { leafId: bInFirst.id }).root);
    const out = adoptAll(held, [S('s1', B)]);
    expect(out).toBe(held);
    expect(holders(out, 's1')).toEqual(['1:b']);
  });

  it('何件まとめて来ても、それぞれ 1 か所に入る', () => {
    const doc = twoSpaces();
    const out = adoptAll(doc, [S('s1', A), S('s2', B), S('s3', C), S('s4', B), S('s5', owner('zzz'))]);
    expect(holders(out, 's1')).toEqual(['1:a']);
    expect(holders(out, 's2')).toEqual(['2:b']);
    expect(holders(out, 's3')).toEqual(['2:c']);
    expect(holders(out, 's4')).toEqual(['2:b']);
    expect(holders(out, 's5')).toEqual([]);
    expect([...ownedSessionIds(out)].sort()).toEqual(['s1', 's2', 's3', 's4']);
    expectValid(out);
    // もう一度かけても変わらない
    expect(adoptAll(out, [S('s1', A), S('s2', B)])).toBe(out);
  });

  it('生きていないセッションは、全ワークスペースから落とす', () => {
    const doc = adoptAll(twoSpaces(), [S('s1', A), S('s2', B), S('s3', C)]);
    const out = pruneAll(doc, ['s2']);
    expect([...ownedSessionIds(out)]).toEqual(['s2']);
    expect(pruneAll(out, ['s2'])).toBe(out);
  });
});

describe('claimSession / revealWorktree / revealSession', () => {
  /** 1: [a b] / *2: [b c]。 */
  function twoSpaces() {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    return openWorktree(openWorktree(doc, B), C);
  }
  const where = (doc: WorkspacesDoc, session: string) =>
    doc.workspaces.flatMap((w) =>
      leaves(w.root).flatMap((l) => [
        ...(l.sessions.includes(session) ? [`${w.name}:${l.root.replace('/wt/', '')}`] : []),
        ...(['right', 'bottom'] as const)
          .filter((side) => l.panes[side].sessions.includes(session))
          .map((side) => `${w.name}:${l.root.replace('/wt/', '')}:${side}`),
      ]),
    );
  const leafOf = (doc: WorkspacesDoc, wsName: string, o: TileOwner) =>
    leaves(doc.workspaces.find((w) => w.name === wsName)!.root).find((l) => l.root === o.root)!;

  it('持ち主を移すと、ほかのワークスペースが持っていたぶんも外れる (持ち主は 1 か所)', () => {
    const doc = twoSpaces();
    const [first, second] = doc.workspaces;
    // 裏のワークスペースの b が持っているセッションを、表の b のペインへ移す
    const held = claimSession(doc, first.id, 's1', { leafId: leafOf(doc, '1', B).id });
    expect(where(held, 's1')).toEqual(['1:b']);
    const moved = claimSession(held, second.id, 's1', { leafId: leafOf(doc, '2', B).id, pane: 'bottom' }, { cli: true });
    expect(where(moved, 's1')).toEqual(['2:b:bottom']);
    expect(leafOf(moved, '2', B).panes.bottom.cliViews).toEqual(['s1']);
    expectValid(moved);
  });

  it('行き先のワークスペースやタイルが無ければ何も変えない (ほかの持ち主からも外さない)', () => {
    const doc = twoSpaces();
    const held = claimSession(doc, doc.workspaces[0].id, 's1', { leafId: leafOf(doc, '1', B).id });
    expect(claimSession(held, 'gone', 's1', { leafId: 'x' })).toBe(held);
    expect(claimSession(held, doc.workspaces[1].id, 's1', { leafId: 'gone' })).toBe(held);
  });

  // 真理値表: その worktree のタイルがどこにあるか
  it.each<[string, TileOwner, string[], string]>([
    ['表示中のワークスペースにある → そこへフォーカス', C, ['1:[a b]', '*2:[b c]'], 'c'],
    ['表にも裏にもある → 表のほう', B, ['1:[a b]', '*2:[b c]'], 'b'],
    ['裏にだけある → そのワークスペースへ切り替える', A, ['*1:[a b]', '2:[b c]'], 'a'],
    ['どこにも無い → 表示中のワークスペースに並べる', owner('d'), ['1:[a b]', '*2:[b c d]'], 'd'],
  ])('revealWorktree: %s', (_name, o, tabs, focus) => {
    const out = revealWorktree(twoSpaces(), o);
    expect(view(out)).toEqual({ tabs, focus, shown: true });
    expectValid(out);
  });

  it('revealSession: 本体のタブなら、そのワークスペースへ切り替えて前面に出し、ビューを合わせる', () => {
    const doc = twoSpaces();
    const target = leafOf(doc, '1', A);
    let held = claimSession(doc, doc.workspaces[0].id, 's1', { leafId: target.id });
    held = claimSession(held, doc.workspaces[0].id, 's2', { leafId: target.id }); // s2 が前面
    const out = revealSession(setShown(held, false), 's1', () => 'term')!;
    expect(view(out)).toMatchObject({ tabs: ['*1:[a b]', '2:[b c]'], focus: 'a', shown: true });
    expect(leafOf(out, '1', A)).toMatchObject({ activeSession: 's1', view: 'term' });
  });

  it('revealSession: ペインにあるなら、そのペインを開く', () => {
    const doc = twoSpaces();
    const target = leafOf(doc, '2', C);
    const held = claimSession(doc, doc.workspaces[1].id, 's1', { leafId: target.id, pane: 'right' });
    expect(leafOf(held, '2', C).panes.right.open).toBe(false);
    const out = revealSession(held, 's1', () => 'term')!;
    expect(leafOf(out, '2', C).panes.right.open).toBe(true);
    // ペインにあるセッションでは、本体のビューや前面のタブは触らない
    expect(leafOf(out, '2', C).view).toBe(target.view);
    expect(view(out).focus).toBe('c');
  });

  it('revealSession: 誰も持っていなければ null', () => {
    expect(revealSession(twoSpaces(), 'nobody', () => 'term')).toBeNull();
  });
});

describe('sliceIdsByRoot (保存スライスの生存判定)', () => {
  it('worktree ごとに、全ワークスペースのタイルとペインの id を集める', () => {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    doc = openWorktree(doc, B);
    const map = sliceIdsByRoot(doc);
    expect([...map.keys()].sort()).toEqual(['/wt/a', '/wt/b']);
    expect(map.get('/wt/a')).toHaveLength(3); // タイル 1 枚 + ペイン 2 つ
    expect(map.get('/wt/b')).toHaveLength(6); // 表と裏に 1 枚ずつ
    const bLeaves = allLeaves(doc).filter((l) => l.root === B.root);
    for (const l of bLeaves) expect(map.get('/wt/b')).toEqual(expect.arrayContaining([l.id, l.panes.right.id, l.panes.bottom.id]));
  });
});

describe('sanitizeDoc', () => {
  it('正しい文書はそのまま戻る', () => {
    let doc = opened(A, B);
    doc = addWorkspace(doc);
    doc = openWorktree(doc, C);
    expect(sanitizeDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it('ワークスペースをまたいで重なる id とセッションは、先のものを残す', () => {
    const tile = leaf('same', A, 'term', ['s1']);
    const out = sanitizeDoc({
      version: 1,
      activeId: 'w1',
      shown: true,
      workspaces: [
        { id: 'w1', name: '1', root: tile, focusedLeafId: 'same' },
        { id: 'w1', name: '2', root: { ...tile, sessions: ['s1', 's2'] }, focusedLeafId: 'same' },
      ],
    })!;
    expectValid(out);
    expect(out.workspaces[0].id).toBe('w1');
    expect(leaves(out.workspaces[0].root)[0]).toMatchObject({ id: 'same', sessions: ['s1'] });
    expect(leaves(out.workspaces[1].root)[0].sessions).toEqual(['s2']);
    // 2 つ目のタイルは id を振り直されたので、保存してあったフォーカスは無効になる
    expect(out.workspaces[1].focusedLeafId).toBeNull();
  });

  it('壊れた部分だけを直す: 木が壊れていれば空に、名前が無ければ番号を、表示先が無ければ先頭を', () => {
    const out = sanitizeDoc({
      version: 1,
      activeId: 'gone',
      workspaces: [
        { id: 'w1', name: '  ', root: 'broken', focusedLeafId: 3 },
        null,
        { id: 'w2', name: '1', root: leaf('t', A), focusedLeafId: 'nope' },
      ],
    })!;
    expect(view(out)).toEqual({ tabs: ['*2:∅', '1:a'], focus: null, shown: false });
    expect(out.workspaces.map((w) => w.focusedLeafId)).toEqual([null, null]);
  });

  it('持ち主の無いタイルは捨てる', () => {
    const out = sanitizeDoc({
      version: 1,
      activeId: 'w1',
      shown: true,
      workspaces: [{ id: 'w1', name: '1', root: { type: 'leaf', id: 'x', view: 'files', sessions: [] } }],
    })!;
    expect(view(out).tabs).toEqual(['*1:∅']);
  });

  it.each([null, undefined, 'x', 1, [], {}, { version: 2, workspaces: [] }, { version: 1, workspaces: [] }, { version: 1 }])(
    '形になっていない値 (%j) は null',
    (value) => {
      expect(sanitizeDoc(value)).toBeNull();
    },
  );
});

describe('migrateLegacy (ワークスペースを保存していなかった頃のデータ)', () => {
  it('何も開いていなければ、最初の状態', () => {
    expect(view(migrateLegacy({ open: [], focused: null, subtreeOf: () => null }))).toEqual({
      tabs: ['*1:∅'],
      focus: null,
      shown: false,
    });
  });

  it('選択していた worktree が 1 枚のタイルになり、そこにフォーカスがある', () => {
    const doc = migrateLegacy({ open: [A], focused: A, subtreeOf: () => null });
    expect(view(doc)).toEqual({ tabs: ['*1:a'], focus: 'a', shown: true });
  });

  it('保存してあったタイル一式があれば、それを引き継ぐ', () => {
    const saved = split('column', leaf('f', A), leaf('g', A, 'git'));
    const doc = migrateLegacy({ open: [A], focused: A, subtreeOf: (o) => (o.root === A.root ? saved : null) });
    expect(view(doc).tabs).toEqual(['*1:{a a}']);
    expect(leaves(activeWorkspace(doc).root).map((l) => l.id)).toEqual(['f', 'g']);
  });

  it('並べて開いていた worktree は順に並び、フォーカスは保存どおり。重複は 1 回だけ', () => {
    const doc = migrateLegacy({ open: [A, B, A, C], focused: B, subtreeOf: () => null });
    expect(view(doc)).toEqual({ tabs: ['*1:[a b c]'], focus: 'b', shown: true });
    expectValid(doc);
  });

  it('デッキへ戻った状態で終えていたら (フォーカスなし)、タイルは並べるが表示はデッキ', () => {
    const doc = migrateLegacy({ open: [A, B], focused: null, subtreeOf: () => null });
    expect(view(doc)).toEqual({ tabs: ['*1:[a b]'], focus: null, shown: false });
  });
});

describe('どんな順で操作しても不変条件が保たれる', () => {
  it('開く・落とす・閉じる・ワークスペースの出し入れを繰り返す', () => {
    const owners = [A, B, C];
    const zones: DropZone[] = ['left', 'right', 'top', 'bottom', 'center'];
    let doc = emptyDoc();
    for (let step = 0; step < 240; step++) {
      const o = owners[step % owners.length];
      const ws = doc.workspaces[step % doc.workspaces.length];
      const tiles = leaves(ws.root);
      const target = tiles[step % Math.max(1, tiles.length)]?.id ?? null;
      switch (step % 8) {
        case 0:
        case 1:
          doc = openWorktree(doc, o);
          break;
        case 2:
          doc = dropWorktree(doc, ws.id, o, target, zones[step % zones.length]);
          break;
        case 3:
          if (target) doc = closeLeaf(doc, ws.id, target);
          break;
        case 4:
          doc = adoptAll(doc, [{ id: `s${step}`, kind: 'pty', root: o.root }]);
          break;
        case 5:
          doc = step % 3 === 0 ? addWorkspace(doc) : activateWorkspace(doc, ws.id);
          break;
        case 6:
          doc = step % 5 === 0 ? removeWorkspace(doc, ws.id) : setShown(doc, step % 2 === 0);
          break;
        default:
          doc = closeLeavesWhere(doc, (l) => l.root === o.root && step % 7 === 0);
      }
      expectValid(doc);
      // 文書は保存形式を往復しても同じ
      expect(sanitizeDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    }
  });
});
