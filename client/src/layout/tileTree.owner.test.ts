// タイルが worktree を持つこと (leaf.repoId / leaf.root) にまつわる規則。
// 1 つの木に、別々の worktree のタイルが並ぶ。

import { describe, expect, it } from 'vitest';
import {
  adoptSessions,
  defaultPanes,
  findLeaf,
  insertSubtree,
  leaves,
  makeLeaf,
  sanitize,
  splitLeaf,
  type LeafNode,
  type TileLayout,
  type TileNode,
} from './tileTree';

const A = { repoId: 'r1', root: '/wt/a' };
const B = { repoId: 'r2', root: '/wt/b' };

function leaf(id: string, owner: typeof A, view: LeafNode['view'] = 'term', sessions: string[] = []): LeafNode {
  return {
    type: 'leaf',
    id,
    ...owner,
    view,
    sessions,
    activeSession: sessions[sessions.length - 1] ?? null,
    panes: defaultPanes(),
  };
}

const row = (...children: TileNode[]): TileNode => ({
  type: 'split',
  id: 's',
  dir: 'row',
  sizes: children.map(() => 100 / children.length),
  children,
});

const layoutOf = (root: TileNode | null): TileLayout => ({ version: 2, root });

/** 木の形: row は `[a b]`、column は `{a b}`。 */
function shape(node: TileNode | null): string {
  if (!node) return '∅';
  if (node.type === 'leaf') return node.id;
  const inner = node.children.map(shape).join(' ');
  return node.dir === 'row' ? `[${inner}]` : `{${inner}}`;
}

const holderOf = (layout: TileLayout, session: string) =>
  leaves(layout.root)
    .filter((l) => l.sessions.includes(session))
    .map((l) => l.id);

describe('makeLeaf / splitLeaf', () => {
  it('タイルは作ったときに渡した worktree を持つ', () => {
    expect(makeLeaf('files', A)).toMatchObject({ repoId: 'r1', root: '/wt/a', view: 'files' });
  });

  it('分割でできるタイルは、元のタイルと同じ worktree を持つ', () => {
    const base = row(leaf('a1', A), leaf('b1', B));
    const { root, newLeafId } = splitLeaf(base, 'b1', 'column');
    expect(findLeaf(root, newLeafId!)).toMatchObject(B);
    expect(leaves(root).map((l) => l.root)).toEqual(['/wt/a', '/wt/b', '/wt/b']);
  });

  it('無いタイルを分割しようとしても何も起きない', () => {
    const base = row(leaf('a1', A), leaf('b1', B));
    expect(splitLeaf(base, 'gone', 'row')).toEqual({ root: base, newLeafId: null });
  });
});

describe('adoptSessions (同じ worktree のタイルにだけ入れる)', () => {
  // 真理値表: セッションの worktree × 木にあるタイル × 優先タイル
  it.each<[string, string, string | null, string[]]>([
    // [説明, セッションの root, 優先タイル, 入った先]
    ['同じ worktree のタイルが 1 枚', '/wt/a', null, ['a1']],
    ['優先タイルが同じ worktree', '/wt/b', 'b2', ['b2']],
    ['優先タイルが別の worktree → 無視して、同じ worktree の先頭', '/wt/b', 'a1', ['b1']],
    ['その worktree のタイルが無い → 据え置き', '/wt/zzz', 'a1', []],
  ])('%s', (_name, root, prefer, expected) => {
    const base = layoutOf(row(leaf('a1', A), leaf('b1', B), leaf('b2', B)));
    const out = adoptSessions(base, [{ id: 'new', kind: 'pty', root }], prefer);
    expect(holderOf(out, 'new')).toEqual(expected);
    if (expected.length === 0) expect(out).toBe(base);
  });

  it('エージェントのセッションは、同じ worktree の chat ビューのタイルにだけ入る', () => {
    const base = layoutOf(row(leaf('a-chat', A, 'chat'), leaf('b-term', B, 'term'), leaf('b-chat', B, 'chat')));
    expect(holderOf(adoptSessions(base, [{ id: 'x', kind: 'sdk', root: '/wt/b' }], null), 'x')).toEqual(['b-chat']);
    // 別の worktree の chat タイルしか無ければ据え置き
    const onlyA = layoutOf(row(leaf('a-chat', A, 'chat'), leaf('b-term', B, 'term')));
    expect(adoptSessions(onlyA, [{ id: 'x', kind: 'sdk', root: '/wt/b' }], null)).toBe(onlyA);
  });

  it('木が空なら何もしない (タイルを勝手に作らない)', () => {
    const empty = layoutOf(null);
    expect(adoptSessions(empty, [{ id: 'x', kind: 'pty', root: '/wt/a' }], null)).toBe(empty);
  });

  it('worktree の違うセッションをまとめて渡しても、それぞれの worktree のタイルへ分かれる', () => {
    const base = layoutOf(row(leaf('a1', A), leaf('b1', B)));
    const out = adoptSessions(
      base,
      [
        { id: 'sa', kind: 'pty', root: '/wt/a' },
        { id: 'sb', kind: 'pty', root: '/wt/b' },
        { id: 'sz', kind: 'pty', root: '/wt/zzz' },
      ],
      'a1',
    );
    expect(holderOf(out, 'sa')).toEqual(['a1']);
    expect(holderOf(out, 'sb')).toEqual(['b1']);
    expect(holderOf(out, 'sz')).toEqual([]);
  });
});

describe('insertSubtree', () => {
  it('空の木には、そのまま入る', () => {
    const one = leaf('a1', A);
    expect(insertSubtree(null, one, null)).toBe(one);
  });

  it('指定したタイルの右隣へ。指定が無い / 見つからなければ末尾のタイルの右隣へ', () => {
    const base = row(leaf('a1', A), leaf('a2', A));
    expect(shape(insertSubtree(base, leaf('b1', B), 'a1'))).toBe('[a1 b1 a2]');
    expect(shape(insertSubtree(base, leaf('b1', B), null))).toBe('[a1 a2 b1]');
    expect(shape(insertSubtree(base, leaf('b1', B), 'gone'))).toBe('[a1 a2 b1]');
  });

  it('向きと前後を選べる', () => {
    const base = row(leaf('a1', A), leaf('a2', A));
    expect(shape(insertSubtree(base, leaf('b1', B), 'a1', 'column', false))).toBe('[{a1 b1} a2]');
    expect(shape(insertSubtree(base, leaf('b1', B), 'a1', 'row', true))).toBe('[b1 a1 a2]');
  });

  it('分割ごと入れられる。同じ向きの入れ子は 1 段にまとまる', () => {
    const base = row(leaf('a1', A), leaf('a2', A));
    const column: TileNode = {
      type: 'split',
      id: 't',
      dir: 'column',
      sizes: [60, 40],
      children: [leaf('b1', B), leaf('b2', B)],
    };
    expect(shape(insertSubtree(base, column, 'a1'))).toBe('[a1 {b1 b2} a2]');
    const sameDir: TileNode = { ...column, dir: 'row' };
    const out = insertSubtree(base, sameDir, 'a1');
    expect(shape(out)).toBe('[a1 b1 b2 a2]');
    expect(out.type === 'split' && out.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(100);
  });
});

describe('sanitize (タイルの持ち主)', () => {
  const raw = (id: string, owner?: { repoId?: unknown; root?: unknown }) => ({
    type: 'leaf',
    id,
    view: 'files',
    sessions: [],
    activeSession: null,
    ...owner,
  });
  const rawRow = (...children: unknown[]) => ({ type: 'split', id: 's', dir: 'row', sizes: children.map(() => 1), children });

  it('持ち主を持つタイルは、そのまま戻る', () => {
    const out = sanitize({ version: 2, root: rawRow(raw('x', A), raw('y', B)) })!;
    expect(leaves(out.root).map((l) => [l.id, l.repoId, l.root])).toEqual([
      ['x', 'r1', '/wt/a'],
      ['y', 'r2', '/wt/b'],
    ]);
  });

  it('持ち主の無いタイル (worktree ごとに保存していた頃のデータ) は、渡した worktree で補う', () => {
    const out = sanitize({ version: 2, root: rawRow(raw('x'), raw('y')) }, { fallback: A })!;
    expect(leaves(out.root).map((l) => l.root)).toEqual(['/wt/a', '/wt/a']);
  });

  it('補う worktree も無ければ、持ち主の無いタイルだけを捨てる', () => {
    const out = sanitize({ version: 2, root: rawRow(raw('x'), raw('y', B), raw('z', { repoId: 'r', root: '' })) })!;
    expect(leaves(out.root).map((l) => l.id)).toEqual(['y']);
    // 全部が持ち主なしなら、レイアウトごと無効
    expect(sanitize({ version: 2, root: rawRow(raw('x'), raw('y')) })).toBeNull();
  });

  it('自分の持ち主を持つタイルは、補う worktree より自分のものを使う', () => {
    const out = sanitize({ version: 2, root: rawRow(raw('x', B), raw('y')) }, { fallback: A })!;
    expect(leaves(out.root).map((l) => l.root)).toEqual(['/wt/b', '/wt/a']);
  });

  it('複数の木を続けて検証すると、id とセッションの持ち主が木をまたいで重ならない', () => {
    const seenIds = new Set<string>();
    const seenSessions = new Set<string>();
    const first = sanitize(
      { version: 2, root: { ...raw('same', A), sessions: ['s1', 's2'] } },
      { seenIds, seenSessions },
    )!;
    const second = sanitize(
      { version: 2, root: { ...raw('same', B), sessions: ['s2', 's3'] } },
      { seenIds, seenSessions },
    )!;
    const [l1] = leaves(first.root);
    const [l2] = leaves(second.root);
    expect(l1.id).toBe('same');
    expect(l2.id).not.toBe('same');
    expect(l1.sessions).toEqual(['s1', 's2']);
    expect(l2.sessions).toEqual(['s3']);
    // ペインの id も含めて全部別
    const ids = [l1, l2].flatMap((l) => [l.id, l.panes.right.id, l.panes.bottom.id]);
    expect(new Set(ids).size).toBe(6);
  });
});
