import { describe, expect, it } from 'vitest';
import { foldLegacyLayout } from './legacyLayout';
import { defaultPanes, leaves, type LeafNode, type Panes, type TileNode } from './tileTree';

const OWNER = { repoId: 'r', root: '/wt' };

function leaf(
  id: string,
  view: LeafNode['view'],
  sessions: string[] = [],
  extra: Partial<LeafNode> = {},
): LeafNode {
  const panes = defaultPanes();
  // テストで id を読めるように、ペインの id をタイルの id から作る
  panes.right.id = `${id}-r`;
  panes.bottom.id = `${id}-b`;
  return { type: 'leaf', id, ...OWNER, view, sessions, activeSession: sessions[0] ?? null, panes, ...extra };
}
const split = (dir: 'row' | 'column', ...children: TileNode[]): TileNode => ({
  type: 'split',
  id: `s-${children.map((c) => c.id).join('')}`,
  dir,
  sizes: children.map(() => 100 / children.length),
  children,
});

/** 残ったタイルと、それぞれが持っているもの。 */
function summary(node: TileNode) {
  return leaves(node).map((l) => ({
    id: l.id,
    body: l.sessions,
    right: l.panes.right.sessions,
    bottom: l.panes.bottom.sessions,
    open: [l.panes.right.open ? 'right' : '', l.panes.bottom.open ? 'bottom' : ''].filter(Boolean),
  }));
}

const noFiles = () => false;

describe('foldLegacyLayout', () => {
  it('既定の並び (ファイル上 / ターミナル下) は、ファイルのタイル 1 枚 + 下ペインにターミナルになる', () => {
    const out = foldLegacyLayout(split('column', leaf('f', 'files'), leaf('t', 'term', ['s1', 's2'])), noFiles);
    expect(summary(out)).toEqual([{ id: 'f', body: [], right: [], bottom: ['s1', 's2'], open: ['bottom'] }]);
    // 1 枚になったので分割も消える
    expect(out.type).toBe('leaf');
  });

  it('セッションの無いターミナルのタイルは、ただ外れる (ペインは閉じたまま)', () => {
    const out = foldLegacyLayout(split('column', leaf('f', 'files'), leaf('t', 'term')), noFiles);
    expect(summary(out)).toEqual([{ id: 'f', body: [], right: [], bottom: [], open: [] }]);
  });

  // 真理値表: タイルのビュー × ファイルタブの有無 → 畳むか、どのペインへ
  it.each<[LeafNode['view'], boolean, 'right' | 'bottom' | 'kept']>([
    ['term', false, 'bottom'],
    ['cli', false, 'bottom'],
    ['chat', false, 'right'],
    ['term', true, 'kept'], // ファイルタブを持つ → 開いているファイルを失わせない
    ['chat', true, 'kept'],
    ['files', false, 'kept'], // ファイル / Git / デバッグのビューは、そのタイル自体に意味がある
    ['git', false, 'kept'],
    ['debug', false, 'kept'],
  ])('%s ビューのタイル (ファイルタブ %s) → %s', (view, files, expected) => {
    const tree = split('row', leaf('f', 'files'), leaf('x', view, ['s1']));
    const out = foldLegacyLayout(tree, (id) => files && id === 'x');
    const ids = leaves(out).map((l) => l.id);
    if (expected === 'kept') {
      expect(ids).toEqual(['f', 'x']);
      expect(summary(out)[1].body).toEqual(['s1']);
    } else {
      expect(ids).toEqual(['f']);
      expect(summary(out)[0][expected]).toEqual(['s1']);
      expect(summary(out)[0].open).toEqual([expected]);
    }
  });

  it('畳むタイル自身のペインにファイルタブがあっても、畳まない', () => {
    const tree = split('row', leaf('f', 'files'), leaf('t', 'term', ['s1']));
    const out = foldLegacyLayout(tree, (id) => id === 't-b');
    expect(leaves(out).map((l) => l.id)).toEqual(['f', 't']);
  });

  it('畳むタイルのペインにあったセッションも、CLI 表示の印ごと一緒に移る', () => {
    const panes: Panes = defaultPanes();
    panes.right = { ...panes.right, id: 't-r', sessions: ['p1'], cliViews: ['p1'] };
    panes.bottom = { ...panes.bottom, id: 't-b', sessions: ['p2'], cliViews: [] };
    const tree = split('row', leaf('f', 'files'), leaf('t', 'term', ['s1'], { panes }));
    const out = foldLegacyLayout(tree, noFiles);
    const [f] = leaves(out);
    expect(f.panes.bottom.sessions).toEqual(['s1', 'p1', 'p2']);
    expect(f.panes.bottom.cliViews).toEqual(['p1']);
  });

  it('主タイルは木の順で最初のファイルビュー。ファイルビューが無ければ先頭のタイル', () => {
    const filesSecond = foldLegacyLayout(split('row', leaf('t', 'term', ['s1']), leaf('f', 'files')), noFiles);
    expect(summary(filesSecond)).toEqual([{ id: 'f', body: [], right: [], bottom: ['s1'], open: ['bottom'] }]);

    const noFilesView = foldLegacyLayout(
      split('row', leaf('t1', 'term', ['s1']), leaf('c', 'chat', ['s2']), leaf('t2', 'term', ['s3'])),
      noFiles,
    );
    // 先頭のターミナルのタイルが主になり、自分のセッションは本体に持ったまま
    expect(summary(noFilesView)).toEqual([
      { id: 't1', body: ['s1'], right: ['s2'], bottom: ['s3'], open: ['right', 'bottom'] },
    ]);
  });

  it('主タイルが既に持っていたペインの中身は残し、後ろへ足す', () => {
    const panes: Panes = defaultPanes();
    panes.bottom = { ...panes.bottom, id: 'f-b', sessions: ['old'], open: false };
    const tree = split('column', leaf('f', 'files', [], { panes }), leaf('t', 'term', ['s1']));
    const [f] = leaves(foldLegacyLayout(tree, noFiles));
    expect(f.panes.bottom).toMatchObject({ id: 'f-b', sessions: ['old', 's1'], open: true });
  });

  it('1 枚だけの木はそのまま (同じ参照)', () => {
    const only = leaf('f', 'files', ['s1']);
    expect(foldLegacyLayout(only, noFiles)).toBe(only);
  });

  it('入れ子の分割でも、畳めるものだけが抜けて残りの形は保たれる', () => {
    const tree = split(
      'row',
      split('column', leaf('f', 'files'), leaf('t', 'term', ['s1'])),
      split('column', leaf('g', 'git'), leaf('c', 'chat', ['s2'])),
    );
    const out = foldLegacyLayout(tree, noFiles);
    expect(summary(out)).toEqual([
      { id: 'f', body: [], right: ['s2'], bottom: ['s1'], open: ['right', 'bottom'] },
      { id: 'g', body: [], right: [], bottom: [], open: [] },
    ]);
    expect(out.type === 'split' && out.dir).toBe('row');
  });

  it('開いていたタイルが全部畳まれて、残りがヘッダーだけになるなら開き直す', () => {
    const tree = split(
      'row',
      leaf('f', 'files', [], { minimized: true }),
      leaf('g', 'git', [], { minimized: true }),
      leaf('t', 'term', ['s1']),
    );
    const out = foldLegacyLayout(tree, noFiles);
    expect(leaves(out).map((l) => [l.id, !!l.minimized])).toEqual([
      ['f', false],
      ['g', false],
    ]);
    // 開いているタイルが残るなら、畳んであるものはそのまま
    const mixed = foldLegacyLayout(
      split('row', leaf('f', 'files'), leaf('g', 'git', [], { minimized: true }), leaf('t', 'term')),
      noFiles,
    );
    expect(leaves(mixed).map((l) => [l.id, !!l.minimized])).toEqual([
      ['f', false],
      ['g', true],
    ]);
  });

  it('セッションはどれも失われず、持ち主は 1 か所のまま', () => {
    const tree = split(
      'row',
      leaf('f', 'files', ['a']),
      leaf('t1', 'term', ['b', 'c']),
      leaf('c1', 'chat', ['d']),
      leaf('t2', 'cli', ['e']),
      leaf('g', 'git', ['f']),
    );
    const out = foldLegacyLayout(tree, noFiles);
    const all = leaves(out).flatMap((l) => [...l.sessions, ...l.panes.right.sessions, ...l.panes.bottom.sessions]);
    expect(all.slice().sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(new Set(all).size).toBe(all.length);
  });
});
