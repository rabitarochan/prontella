import { describe, expect, it } from 'vitest';
import {
  adoptSessions,
  appendPaneSession,
  defaultPanes,
  findLeaf,
  leaves,
  makeLeaf,
  moveLeaf,
  moveSessionTo,
  ownerOfSession,
  PANE_DEFAULT_SIZE,
  PANE_MAX_SIZE,
  PANE_MIN_SIZE,
  PANE_SIDES,
  paneIds,
  pruneSessions,
  removeLeaf,
  removePaneSession,
  sanitize,
  setPaneOpen,
  setPaneSize,
  splitLeaf,
  swapLeaves,
  type LeafNode,
  type PaneSide,
  type SessionOwner,
  type TileNode,
  type TileLayout,
} from './tileTree';

function leaf(id: string, sessions: string[] = [], view: LeafNode['view'] = 'term'): LeafNode {
  return {
    type: 'leaf',
    id,
    repoId: 'r',
    root: '/wt',
    view,
    sessions,
    activeSession: sessions[sessions.length - 1] ?? null,
    panes: defaultPanes(),
  };
}

/** 保存データの形の leaf (panes は任意)。sanitize へ渡す用。 */
function rawLeaf(id: string, sessions: string[] = [], panes?: unknown) {
  return { type: 'leaf', id, repoId: 'r', root: '/wt', view: 'term', sessions, activeSession: null, ...(panes === undefined ? {} : { panes }) };
}

function layoutOf(root: TileNode | null): TileLayout {
  return { version: 2, root };
}

/** タイル a (term) と b (chat) が横に並んだレイアウト。 */
const twoLeaves = (a: string[] = [], b: string[] = []): TileLayout =>
  layoutOf({
    type: 'split',
    id: 's',
    dir: 'row',
    sizes: [50, 50],
    children: [leaf('a', a), leaf('b', b, 'chat')],
  });

const paneOf = (layout: TileLayout, leafId: string, side: PaneSide) => findLeaf(layout.root, leafId)!.panes[side];

/** そのセッションを持っている場所を全部数える (不変条件: 常に 1 以下)。 */
function holders(layout: TileLayout, id: string): string[] {
  return leaves(layout.root).flatMap((l) => [
    ...(l.sessions.includes(id) ? [`leaf:${l.id}`] : []),
    ...PANE_SIDES.filter((s) => l.panes[s].sessions.includes(id)).map((s) => `pane:${l.id}:${s}`),
  ]);
}

describe('sanitize (panes)', () => {
  it('panes が無い保存データ (ペイン導入前) は、木をそのままに各タイルへ既定値を補う', () => {
    const out = sanitize({
      version: 2,
      root: { type: 'split', id: 's', dir: 'row', sizes: [50, 50], children: [rawLeaf('a', ['s1']), rawLeaf('b')] },
    })!;
    expect(leaves(out.root).map((l) => l.id)).toEqual(['a', 'b']);
    for (const l of leaves(out.root)) {
      for (const side of PANE_SIDES) {
        expect(l.panes[side]).toMatchObject({ open: false, size: PANE_DEFAULT_SIZE[side], sessions: [], cliViews: [] });
      }
    }
    // ペインの id はタイル・分割・ほかのペインと重ならない
    const ids = ['s', ...leaves(out.root).map((l) => l.id), ...paneIds(out)];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('タイルごとのペインを、そのまま復元する', () => {
    const right = { id: 'r', open: true, size: 500, sessions: ['s1'], cliViews: ['s1'] };
    const out = sanitize({ version: 2, root: rawLeaf('a', [], { right }) })!;
    expect(paneOf(out, 'a', 'right')).toEqual(right);
    expect(paneOf(out, 'a', 'bottom')).toMatchObject({ open: false, sessions: [] });
  });

  it('worktree に 1 組だった試作版のペインは、最初のタイルへ id ごと引き継ぐ', () => {
    const out = sanitize({
      version: 2,
      root: { type: 'split', id: 's', dir: 'row', sizes: [50, 50], children: [rawLeaf('a'), rawLeaf('b')] },
      panes: {
        right: { id: 'old-r', open: true, size: 400, sessions: ['s1'], cliViews: [] },
        bottom: { id: 'old-b', open: false, size: 300, sessions: ['s2'], cliViews: ['s2'] },
      },
    })!;
    // id が同じなら、その id で保存してあるファイルタブとグループ分割がそのまま付いてくる
    expect(paneOf(out, 'a', 'right')).toMatchObject({ id: 'old-r', open: true, sessions: ['s1'] });
    expect(paneOf(out, 'a', 'bottom')).toMatchObject({ id: 'old-b', sessions: ['s2'], cliViews: ['s2'] });
    expect(paneOf(out, 'b', 'right').sessions).toEqual([]);
    expect(paneIds(out)).toContain('old-r');
  });

  it('試作版のペインがあっても、タイルが 1 枚も無ければ捨てる', () => {
    const out = sanitize({ version: 2, root: null, panes: { right: { id: 'r', sessions: ['s1'] } } })!;
    expect(out).toEqual({ version: 2, root: null });
  });

  it('同じセッションを本体とペインが持っていたら、木のどこにあっても本体が勝つ', () => {
    const out = sanitize({
      version: 2,
      root: {
        type: 'split',
        id: 's',
        dir: 'row',
        sizes: [50, 50],
        children: [
          // a のペインが s1 と s2 を持つが、s1 は後ろのタイル b の本体も持っている
          rawLeaf('a', [], { right: { id: 'ar', sessions: ['s1', 's2'], cliViews: ['s1', 's2'] } }),
          rawLeaf('b', ['s1'], { bottom: { id: 'bb', sessions: ['s2', 's3'] } }),
        ],
      },
    })!;
    expect(holders(out, 's1')).toEqual(['leaf:b']);
    // ペイン同士の重複は、木の順で先のものが勝つ
    expect(holders(out, 's2')).toEqual(['pane:a:right']);
    expect(holders(out, 's3')).toEqual(['pane:b:bottom']);
    // cliViews は「持っているセッション」の部分集合に刈る
    expect(paneOf(out, 'a', 'right').cliViews).toEqual(['s2']);
  });

  it('壊れた値は捨てる: 型違い・重複・範囲外のサイズ・タイルと重なる id', () => {
    const out = sanitize({
      version: 2,
      root: rawLeaf('a', [], {
        right: { id: 'a', open: 'yes', size: 5, sessions: ['s1', 's1', '', 7], cliViews: ['s1', 's1', 'x'] },
        bottom: { id: 'a', size: 999999, sessions: 'nope' },
      }),
    })!;
    const { right, bottom } = findLeaf(out.root, 'a')!.panes;
    expect(right.open).toBe(false);
    expect(right.size).toBe(PANE_MIN_SIZE);
    expect(right.sessions).toEqual(['s1']);
    expect(right.cliViews).toEqual(['s1']);
    expect(bottom.size).toBe(PANE_MAX_SIZE);
    expect(bottom.sessions).toEqual([]);
    // 重なった id はペインの側を振り直す (タイルの id は保存データのキーなので動かさない)
    const ids = [...leaves(out.root).map((l) => l.id), ...paneIds(out)];
    expect(ids[0]).toBe('a');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('panes がオブジェクトでなければ既定値', () => {
    const out = sanitize({ version: 2, root: rawLeaf('a', [], 'broken') })!;
    expect(paneOf(out, 'a', 'right')).toMatchObject({ open: false, sessions: [] });
  });
});

describe('adoptSessions / pruneSessions (panes)', () => {
  it('ペインが持っているセッションは、タイルの本体へ引き戻さない', () => {
    const base = appendPaneSession(twoLeaves(), 'b', 'right', 's1');
    const out = adoptSessions(base, [{ id: 's1', kind: 'pty', root: '/wt' }], 'a');
    expect(out).toBe(base);
  });

  it('どこにも居ないセッションだけを本体へ入れる', () => {
    const base = appendPaneSession(twoLeaves(), 'a', 'bottom', 's1');
    const out = adoptSessions(base, [{ id: 's1', kind: 'pty', root: '/wt' }, { id: 's2', kind: 'pty', root: '/wt' }], 'a');
    expect(holders(out, 's1')).toEqual(['pane:a:bottom']);
    expect(holders(out, 's2')).toEqual(['leaf:a']);
  });

  it('生きていないセッションはペインからも落とす (CLI 表示の印ごと)', () => {
    let base = appendPaneSession(twoLeaves(['s0']), 'b', 'right', 's1', true);
    base = appendPaneSession(base, 'b', 'right', 's2');
    const out = pruneSessions(base, ['s0', 's2']);
    expect(paneOf(out, 'b', 'right').sessions).toEqual(['s2']);
    expect(paneOf(out, 'b', 'right').cliViews).toEqual([]);
    expect(holders(out, 's0')).toEqual(['leaf:a']);
    // 触っていないタイルは同じ参照のまま
    expect(findLeaf(out.root, 'a')).toBe(findLeaf(base.root, 'a'));
  });

  it('落とすものが無ければ同じ参照を返す', () => {
    const base = appendPaneSession(twoLeaves(['s0']), 'a', 'right', 's1');
    expect(pruneSessions(base, ['s0', 's1'])).toBe(base);
  });
});

describe('moveSessionTo', () => {
  it('本体 → 同じタイルのペイン: 本体から外れ、隣のタブがアクティブになる', () => {
    const out = moveSessionTo(twoLeaves(['s1', 's2']), 's2', { leafId: 'a', pane: 'right' });
    expect(holders(out, 's2')).toEqual(['pane:a:right']);
    const a = findLeaf(out.root, 'a')!;
    expect(a.sessions).toEqual(['s1']);
    expect(a.activeSession).toBe('s1');
  });

  it('ペイン → 本体: 移した先でアクティブになり、CLI 表示の印は消える', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'a', 'right', 's9', true);
    const out = moveSessionTo(base, 's9', { leafId: 'a' });
    expect(holders(out, 's9')).toEqual(['leaf:a']);
    expect(findLeaf(out.root, 'a')!.activeSession).toBe('s9');
    expect(paneOf(out, 'a', 'right').cliViews).toEqual([]);
  });

  it('別のタイルのペインへ、別のタイルの本体へも同じ操作で移る', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'a', 'right', 's9');
    expect(holders(moveSessionTo(base, 's9', { leafId: 'a', pane: 'bottom' }), 's9')).toEqual(['pane:a:bottom']);
    expect(holders(moveSessionTo(base, 's9', { leafId: 'b', pane: 'right' }), 's9')).toEqual(['pane:b:right']);
    expect(holders(moveSessionTo(base, 's9', { leafId: 'b' }), 's9')).toEqual(['leaf:b']);
    expect(holders(moveSessionTo(base, 's1', { leafId: 'b', pane: 'bottom' }), 's1')).toEqual(['pane:b:bottom']);
  });

  it('cli はペインへ移すときの見せ方として残る', () => {
    const out = moveSessionTo(twoLeaves(['s1']), 's1', { leafId: 'b', pane: 'bottom' }, { cli: true });
    expect(paneOf(out, 'b', 'bottom').cliViews).toEqual(['s1']);
  });

  it('持ち主がいないセッションも、行き先に入る', () => {
    const out = moveSessionTo(twoLeaves(), 'orphan', { leafId: 'a', pane: 'right' });
    expect(holders(out, 'orphan')).toEqual(['pane:a:right']);
  });

  it('何も変わらないときは同じ参照: 既に持っている / 行き先のタイルが無い', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'a', 'right', 's9');
    expect(moveSessionTo(base, 's9', { leafId: 'a', pane: 'right' })).toBe(base);
    expect(moveSessionTo(base, 's1', { leafId: 'a' })).toBe(base);
    expect(moveSessionTo(base, 's1', { leafId: 'gone' })).toBe(base);
    expect(moveSessionTo(base, 's1', { leafId: 'gone', pane: 'right' })).toBe(base);
    expect(moveSessionTo(layoutOf(null), 's1', { leafId: 'a' })).toEqual(layoutOf(null));
  });

  it('どんな順で動かしても、持ち主は常にちょうど 1 つ', () => {
    const targets: SessionOwner[] = [
      { leafId: 'a' },
      { leafId: 'b' },
      { leafId: 'a', pane: 'right' },
      { leafId: 'a', pane: 'bottom' },
      { leafId: 'b', pane: 'right' },
      { leafId: 'b', pane: 'bottom' },
    ];
    const sessions = ['s1', 's2', 's3'];
    let layout = twoLeaves(['s1', 's2'], ['s3']);
    // 全ての (セッション, 行き先) を、ずらしながら 3 周
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < sessions.length; i++) {
        for (let j = 0; j < targets.length; j++) {
          const target = targets[(j + i + round) % targets.length];
          layout = moveSessionTo(layout, sessions[i], target, { cli: (i + j) % 2 === 0 });
          for (const id of sessions) expect(holders(layout, id)).toHaveLength(1);
          expect(ownerOfSession(layout, sessions[i])).toEqual(target);
          // CLI 表示の印は、そのペインが持っているセッションにしか付かない
          for (const l of leaves(layout.root)) {
            for (const side of PANE_SIDES) {
              expect(l.panes[side].cliViews.every((s) => l.panes[side].sessions.includes(s))).toBe(true);
            }
          }
        }
      }
    }
  });
});

describe('新規作成の順序 (養子縁組と所有の主張は、どちらが先でもよい)', () => {
  // サーバーは作成の応答より先に一覧の更新を配る。ペインに作ったセッションは、
  // 作った側が所有を主張する前に adoptSessions がタイルの本体へ入れていることがある。
  const claim = (layout: TileLayout, id: string) =>
    moveSessionTo(layout, id, { leafId: 'a', pane: 'bottom' });

  it.each([
    ['pty', 'leaf:a'],
    ['sdk', 'leaf:b'], // エージェントのセッションは chat ビューのタイルへ入る
  ] as const)('養子縁組 → 主張 (%s): 本体から外れてペインだけが持つ', (kind, adoptedBy) => {
    const adopted = adoptSessions(twoLeaves(), [{ id: 'new', kind, root: '/wt' }], null);
    expect(holders(adopted, 'new')).toEqual([adoptedBy]);
    expect(holders(claim(adopted, 'new'), 'new')).toEqual(['pane:a:bottom']);
  });

  it('主張 → 養子縁組: 養子縁組は何もしない', () => {
    const claimed = claim(twoLeaves(), 'new');
    expect(adoptSessions(claimed, [{ id: 'new', kind: 'pty', root: '/wt' }], null)).toBe(claimed);
    expect(holders(claimed, 'new')).toEqual(['pane:a:bottom']);
  });

  it('既に 2 か所以上が持っている状態からでも、移せば持ち主は 1 つに戻る', () => {
    // 破れた状態を直接作る (appendPaneSession は「足す」だけで、ほかから外さない)
    let broken = appendPaneSession(twoLeaves(['s1']), 'a', 'right', 's1');
    broken = appendPaneSession(broken, 'b', 'bottom', 's1');
    expect(holders(broken, 's1')).toEqual(['leaf:a', 'pane:a:right', 'pane:b:bottom']);
    const cases: [SessionOwner, string][] = [
      [{ leafId: 'a', pane: 'right' }, 'pane:a:right'],
      [{ leafId: 'b', pane: 'bottom' }, 'pane:b:bottom'],
      [{ leafId: 'a' }, 'leaf:a'],
      [{ leafId: 'b' }, 'leaf:b'],
      [{ leafId: 'b', pane: 'right' }, 'pane:b:right'],
    ];
    for (const [target, expected] of cases) {
      expect(holders(moveSessionTo(broken, 's1', target), 's1')).toEqual([expected]);
    }
  });
});

describe('ペインの開閉とサイズ', () => {
  it('変わらないときは同じ参照を返す (保存の空振りを増やさない)', () => {
    const base = twoLeaves();
    expect(setPaneOpen(base, 'a', 'right', false)).toBe(base);
    expect(setPaneSize(base, 'a', 'right', PANE_DEFAULT_SIZE.right)).toBe(base);
    expect(removePaneSession(base, 'a', 'right', 'nope')).toBe(base);
    // 無いタイルを指しても壊れない
    expect(setPaneOpen(base, 'gone', 'right', true)).toBe(base);
    expect(setPaneOpen(layoutOf(null), 'a', 'right', true)).toEqual(layoutOf(null));
  });

  it('サイズは下限と上限に収める', () => {
    const base = twoLeaves();
    expect(paneOf(setPaneSize(base, 'a', 'right', 10), 'a', 'right').size).toBe(PANE_MIN_SIZE);
    expect(paneOf(setPaneSize(base, 'a', 'bottom', 1e9), 'a', 'bottom').size).toBe(PANE_MAX_SIZE);
    expect(paneOf(setPaneSize(base, 'a', 'bottom', Number.NaN), 'a', 'bottom').size).toBe(PANE_MIN_SIZE);
  });

  it('開閉は中身 (持っているセッション) にも、ほかのタイルのペインにも触れない', () => {
    const base = appendPaneSession(twoLeaves(), 'a', 'right', 's1', true);
    const opened = setPaneOpen(base, 'a', 'right', true);
    const closed = setPaneOpen(opened, 'a', 'right', false);
    expect(paneOf(opened, 'a', 'right').open).toBe(true);
    expect(paneOf(opened, 'b', 'right').open).toBe(false);
    expect(findLeaf(opened.root, 'b')).toBe(findLeaf(base.root, 'b'));
    expect(paneOf(closed, 'a', 'right').sessions).toEqual(['s1']);
    expect(paneOf(closed, 'a', 'right').cliViews).toEqual(['s1']);
  });
});

describe('ペインはタイルと一緒に動く', () => {
  const withPane = () => appendPaneSession(twoLeaves(['s1']), 'a', 'right', 's9');

  it('タイルを動かしても入れ替えても、ペインは同じタイルに付いたまま', () => {
    const base = withPane();
    for (const root of [moveLeaf(base.root!, 'a', 'b', 'column', false), swapLeaves(base.root!, 'a', 'b')]) {
      expect(holders(layoutOf(root), 's9')).toEqual(['pane:a:right']);
      expect(findLeaf(root, 'a')!.panes).toBe(findLeaf(base.root, 'a')!.panes);
    }
  });

  it('タイルを分割すると、新しいタイルは自分のペインを持つ (id は別)', () => {
    const base = withPane();
    const { root, newLeafId } = splitLeaf(base.root!, 'a', 'row');
    const fresh = findLeaf(root, newLeafId!)!;
    expect(fresh.panes.right.sessions).toEqual([]);
    const ids = paneIds(layoutOf(root));
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('タイルを閉じると、そのペインも (id ごと) 消える', () => {
    const base = withPane();
    const gone = findLeaf(base.root, 'a')!.panes.right.id;
    const out = layoutOf(removeLeaf(base.root!, 'a'));
    expect(holders(out, 's9')).toEqual([]);
    expect(paneIds(out)).not.toContain(gone);
  });

  it('新しいタイルは、閉じた空のペインを持つ', () => {
    const fresh = makeLeaf('files', { repoId: 'r', root: '/wt' });
    for (const side of PANE_SIDES) expect(fresh.panes[side]).toMatchObject({ open: false, sessions: [] });
    expect(new Set(paneIds(layoutOf(fresh))).size).toBe(2);
  });
});
