import { describe, expect, it } from 'vitest';
import {
  closeWorktree,
  dropWorktree,
  findWorkspaceLeaf,
  neighborOfWorktree,
  openWorktree,
  pruneWorkspace,
  sanitizeWorkspace,
  setWorkspaceSizes,
  workspaceLeaves,
  type WorkspaceDropZone,
  type WorkspaceLeaf,
  type WorkspaceNode,
  type WorktreeRef,
} from './workspaceTree';

const ref = (name: string): WorktreeRef => ({ repoId: `repo-${name}`, worktreePath: `/wt/${name}` });
const leaf = (name: string): WorkspaceLeaf => ({ type: 'leaf', id: `id-${name}`, ...ref(name) });
const split = (id: string, dir: 'row' | 'column', children: WorkspaceNode[]): WorkspaceNode => ({
  type: 'split',
  id,
  dir,
  sizes: children.map(() => 100 / children.length),
  children,
});

/** 木の形を文字で表す: row は `[a b]`、column は `{a b}`。 */
function shape(node: WorkspaceNode | null): string {
  if (!node) return '∅';
  if (node.type === 'leaf') return node.worktreePath.replace('/wt/', '');
  const inner = node.children.map(shape).join(' ');
  return node.dir === 'row' ? `[${inner}]` : `{${inner}}`;
}

const paths = (node: WorkspaceNode | null) => workspaceLeaves(node).map((l) => l.worktreePath.replace('/wt/', ''));

/** 不変条件: 同じ worktree は 1 か所だけ、id は全部別、split の子は 2 つ以上で sizes の合計は 100。 */
function expectValid(node: WorkspaceNode | null) {
  const all = workspaceLeaves(node);
  expect(new Set(all.map((l) => l.worktreePath)).size).toBe(all.length);
  const ids: string[] = [];
  const walk = (n: WorkspaceNode) => {
    ids.push(n.id);
    if (n.type === 'leaf') return;
    expect(n.children.length).toBeGreaterThanOrEqual(2);
    expect(n.sizes).toHaveLength(n.children.length);
    expect(n.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(100);
    n.children.forEach(walk);
  };
  if (node) walk(node);
  expect(new Set(ids).size).toBe(ids.length);
}

describe('openWorktree (一覧のクリック)', () => {
  it('何も並んでいなければ、その画面だけになる', () => {
    const out = openWorktree(null, ref('a'), null);
    expect(shape(out)).toBe('a');
  });

  it('まだ並んでいない worktree は、指定した画面の右隣へ並ぶ', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b')]);
    expect(shape(openWorktree(root, ref('c'), '/wt/a'))).toBe('[a c b]');
    expect(shape(openWorktree(root, ref('c'), '/wt/b'))).toBe('[a b c]');
  });

  it('隣の指定が無い / 並んでいない画面を指しているときは、末尾の画面の右隣へ', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b')]);
    expect(shape(openWorktree(root, ref('c'), null))).toBe('[a b c]');
    expect(shape(openWorktree(root, ref('c'), '/wt/zzz'))).toBe('[a b c]');
  });

  it('縦に積んだ画面の隣へ開くと、その画面だけが横に割れる', () => {
    const root = split('s', 'column', [leaf('a'), leaf('b')]);
    const out = openWorktree(root, ref('c'), '/wt/a');
    expect(shape(out)).toBe('{[a c] b}');
    expectValid(out);
  });

  it('既に並んでいる worktree なら何も変えない (同じ参照)', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b')]);
    expect(openWorktree(root, ref('b'), '/wt/a')).toBe(root);
  });

  it('開いた分だけ幅を分け合う (隣の画面の取り分を半分もらう)', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b')]);
    const out = openWorktree(root, ref('c'), '/wt/a');
    expect(out.type === 'split' && out.sizes).toEqual([25, 25, 50]);
  });
});

describe('dropWorktree (ドラッグして落とす)', () => {
  const root = () => split('s', 'row', [leaf('a'), leaf('b'), leaf('c')]);

  // 真理値表: 落とす worktree の状態 × 落とす場所
  it.each<[string, string, WorkspaceDropZone, string]>([
    // まだ並んでいない worktree d を b の上へ
    ['d', 'b', 'left', '[a d b c]'],
    ['d', 'b', 'right', '[a b d c]'],
    ['d', 'b', 'top', '[a {d b} c]'],
    ['d', 'b', 'bottom', '[a {b d} c]'],
    ['d', 'b', 'center', '[a d c]'], // b と入れ替わる (b は閉じる)
    // 既に並んでいる a を c の上へ
    ['a', 'c', 'left', '[b a c]'],
    ['a', 'c', 'right', '[b c a]'],
    ['a', 'c', 'top', '[b {a c}]'],
    ['a', 'c', 'bottom', '[b {c a}]'],
    ['a', 'c', 'center', '[c b a]'], // 場所を交換
    // 隣どうしでも同じ規則
    ['a', 'b', 'right', '[b a c]'],
    ['b', 'a', 'left', '[b a c]'],
  ])('%s を %s の %s へ → %s', (name, target, zone, expected) => {
    const out = dropWorktree(root(), ref(name), `/wt/${target}`, zone);
    expect(shape(out)).toBe(expected);
    expectValid(out);
  });

  it.each<WorkspaceDropZone>(['left', 'right', 'top', 'bottom', 'center'])(
    '自分自身の上 (%s) へ落としても何も変わらない',
    (zone) => {
      const r = root();
      expect(dropWorktree(r, ref('b'), '/wt/b', zone)).toBe(r);
    },
  );

  it('動かした画面は同じ leaf のまま (id が変わらない = 中身を作り直さない)', () => {
    const out = dropWorktree(root(), ref('a'), '/wt/c', 'bottom');
    expect(findWorkspaceLeaf(out, '/wt/a')!.id).toBe('id-a');
    const swapped = dropWorktree(root(), ref('a'), '/wt/c', 'center');
    expect(findWorkspaceLeaf(swapped, '/wt/a')!.id).toBe('id-a');
    expect(findWorkspaceLeaf(swapped, '/wt/c')!.id).toBe('id-c');
  });

  it('2 画面だけのとき、片方をもう片方の上下へ移すと縦積みになる', () => {
    const two = split('s', 'row', [leaf('a'), leaf('b')]);
    expect(shape(dropWorktree(two, ref('a'), '/wt/b', 'bottom'))).toBe('{b a}');
    expect(shape(dropWorktree(two, ref('a'), '/wt/b', 'top'))).toBe('{a b}');
  });

  it('落とす先が並んでいない / 何も並んでいないときは、開くのと同じ', () => {
    expect(shape(dropWorktree(root(), ref('d'), '/wt/zzz', 'left'))).toBe('[a b c d]');
    expect(shape(dropWorktree(null, ref('d'), '/wt/zzz', 'center'))).toBe('d');
    // 既に並んでいるものを、無い画面へ落としても増えない
    const r = root();
    expect(dropWorktree(r, ref('a'), '/wt/zzz', 'left')).toBe(r);
  });
});

describe('closeWorktree / neighborOfWorktree', () => {
  it('閉じると残りが詰まり、1 つだけ残れば分割も消える', () => {
    const root = split('s', 'row', [leaf('a'), split('t', 'column', [leaf('b'), leaf('c')])]);
    expect(shape(closeWorktree(root, '/wt/b'))).toBe('[a c]');
    expect(shape(closeWorktree(closeWorktree(root, '/wt/b'), '/wt/a'))).toBe('c');
  });

  it('最後の 1 つを閉じると null、並んでいないものを閉じても同じ参照', () => {
    expect(closeWorktree(leaf('a'), '/wt/a')).toBeNull();
    const root = split('s', 'row', [leaf('a'), leaf('b')]);
    expect(closeWorktree(root, '/wt/zzz')).toBe(root);
    expect(closeWorktree(null, '/wt/a')).toBeNull();
  });

  it('閉じたあとのフォーカスは直前の画面、先頭を閉じるなら直後', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b'), leaf('c')]);
    expect(neighborOfWorktree(root, '/wt/b')?.worktreePath).toBe('/wt/a');
    expect(neighborOfWorktree(root, '/wt/c')?.worktreePath).toBe('/wt/b');
    expect(neighborOfWorktree(root, '/wt/a')?.worktreePath).toBe('/wt/b');
    expect(neighborOfWorktree(leaf('a'), '/wt/a')).toBeNull();
    expect(neighborOfWorktree(root, '/wt/zzz')).toBeNull();
  });
});

describe('pruneWorkspace / setWorkspaceSizes', () => {
  it('生きていない画面だけを外す。外すものが無ければ同じ参照', () => {
    const root = split('s', 'row', [leaf('a'), leaf('b'), leaf('c')]);
    expect(pruneWorkspace(root, () => true)).toBe(root);
    expect(paths(pruneWorkspace(root, (l) => l.worktreePath !== '/wt/b'))).toEqual(['a', 'c']);
    expect(pruneWorkspace(root, () => false)).toBeNull();
    expect(pruneWorkspace(null, () => false)).toBeNull();
  });

  it('境目を動かした結果を、その分割にだけ書く', () => {
    const root = split('s', 'row', [leaf('a'), split('t', 'column', [leaf('b'), leaf('c')])]);
    const out = setWorkspaceSizes(root, 't', [30, 70]);
    expect(out.type === 'split' && out.sizes).toEqual([50, 50]);
    const inner = out.type === 'split' ? out.children[1] : null;
    expect(inner?.type === 'split' && inner.sizes).toEqual([30, 70]);
  });
});

describe('sanitizeWorkspace', () => {
  it('正しい保存データはそのまま戻る', () => {
    const root = split('s', 'row', [leaf('a'), split('t', 'column', [leaf('b'), leaf('c')])]);
    expect(sanitizeWorkspace(JSON.parse(JSON.stringify(root)))).toEqual(root);
  });

  it('同じ worktree が 2 か所にあれば、先のものだけを残す', () => {
    const out = sanitizeWorkspace(split('s', 'row', [leaf('a'), leaf('b'), { ...leaf('a'), id: 'dup' }]));
    expect(shape(out)).toBe('[a b]');
    expectValid(out);
  });

  it('壊れた leaf を落とし、残りが 1 つなら分割も畳む', () => {
    const out = sanitizeWorkspace({
      type: 'split',
      id: 's',
      dir: 'row',
      sizes: [50, 50, 0],
      children: [leaf('a'), { type: 'leaf', id: 'x', repoId: 'r' }, { type: 'leaf', id: 'y', worktreePath: '' }],
    });
    expect(shape(out)).toBe('a');
  });

  it('id の重複・欠落は振り直し、比率が壊れていれば等分にする', () => {
    const out = sanitizeWorkspace({
      type: 'split',
      id: 'same',
      dir: 'nope',
      sizes: ['a', 'b'],
      children: [{ ...leaf('a'), id: 'same' }, { ...leaf('b'), id: undefined }],
    })!;
    expectValid(out);
    expect(out.type === 'split' && out.dir).toBe('row');
    expect(out.type === 'split' && out.sizes).toEqual([50, 50]);
  });

  it('入れ子の同じ向きの分割は 1 段にまとめる', () => {
    const out = sanitizeWorkspace(split('s', 'row', [leaf('a'), split('t', 'row', [leaf('b'), leaf('c')])]));
    expect(shape(out)).toBe('[a b c]');
    expectValid(out);
  });

  it.each([null, undefined, 'x', 3, [], {}, { type: 'split', children: [] }, { type: 'leaf' }])(
    '形になっていない値 (%j) は null',
    (value) => {
      expect(sanitizeWorkspace(value)).toBeNull();
    },
  );
});

describe('どんな順で操作しても不変条件が保たれる', () => {
  it('開く・落とす・閉じるを総当たりに近い順で繰り返す', () => {
    const names = ['a', 'b', 'c', 'd'];
    const zones: WorkspaceDropZone[] = ['left', 'right', 'top', 'bottom', 'center'];
    let root: WorkspaceNode | null = null;
    let step = 0;
    for (let round = 0; round < 4; round++) {
      for (const name of names) {
        for (const target of names) {
          const zone = zones[step % zones.length];
          step += 1;
          root = step % 7 === 0 ? closeWorktree(root, `/wt/${name}`) : dropWorktree(root, ref(name), `/wt/${target}`, zone);
          if (step % 5 === 0) root = openWorktree(root, ref(names[step % names.length]), `/wt/${target}`);
          expectValid(root);
        }
      }
    }
    expect(workspaceLeaves(root).length).toBeGreaterThan(0);
  });
});
