import { describe, expect, it } from 'vitest';
import {
  adoptSessions,
  appendPaneSession,
  defaultPanes,
  leaves,
  moveSessionTo,
  ownerOfSession,
  PANE_DEFAULT_SIZE,
  PANE_MAX_SIZE,
  PANE_MIN_SIZE,
  PANE_SIDES,
  paneIds,
  pruneSessions,
  removePaneSession,
  sanitize,
  setPaneOpen,
  setPaneSize,
  type LeafNode,
  type SessionOwner,
  type TileNode,
  type WorktreeLayout,
} from './tileTree';

function leaf(id: string, sessions: string[] = [], view: LeafNode['view'] = 'term'): LeafNode {
  return { type: 'leaf', id, view, sessions, activeSession: sessions[sessions.length - 1] ?? null };
}

function layoutOf(root: TileNode | null): WorktreeLayout {
  return { version: 2, root, panes: defaultPanes() };
}

const twoLeaves = (a: string[] = [], b: string[] = []): WorktreeLayout =>
  layoutOf({
    type: 'split',
    id: 's',
    dir: 'row',
    sizes: [50, 50],
    children: [leaf('a', a), leaf('b', b, 'chat')],
  });

/** そのセッションを持っている場所を全部数える (不変条件: 常に 1 以下)。 */
function holders(layout: WorktreeLayout, id: string): string[] {
  return [
    ...leaves(layout.root).filter((l) => l.sessions.includes(id)).map((l) => `leaf:${l.id}`),
    ...PANE_SIDES.filter((s) => layout.panes[s].sessions.includes(id)).map((s) => `pane:${s}`),
  ];
}

describe('sanitize (panes)', () => {
  it('panes が無い保存データ (ペイン導入前) は、木をそのままに既定値で補う', () => {
    const out = sanitize({ version: 2, root: leaf('a', ['s1']) });
    expect(out).not.toBeNull();
    expect(leaves(out!.root).map((l) => l.id)).toEqual(['a']);
    for (const side of PANE_SIDES) {
      expect(out!.panes[side]).toMatchObject({
        open: false,
        size: PANE_DEFAULT_SIZE[side],
        sessions: [],
        cliViews: [],
      });
      expect(out!.panes[side].id).not.toBe('');
    }
  });

  it('root が null でもペインは復元する', () => {
    const out = sanitize({
      version: 2,
      root: null,
      panes: { right: { id: 'r', open: true, size: 500, sessions: ['s1'], cliViews: [] } },
    });
    expect(out!.root).toBeNull();
    expect(out!.panes.right).toEqual({ id: 'r', open: true, size: 500, sessions: ['s1'], cliViews: [] });
  });

  it('同じセッションをタイルとペインの両方が持っていたら、タイルが勝つ', () => {
    const out = sanitize({
      version: 2,
      root: leaf('a', ['s1']),
      panes: {
        right: { id: 'r', open: true, size: 400, sessions: ['s1', 's2'], cliViews: ['s1', 's2'] },
        bottom: { id: 'b', open: false, size: 300, sessions: ['s2', 's3'], cliViews: [] },
      },
    })!;
    expect(holders(out, 's1')).toEqual(['leaf:a']);
    expect(holders(out, 's2')).toEqual(['pane:right']);
    expect(holders(out, 's3')).toEqual(['pane:bottom']);
    // cliViews は「持っているセッション」の部分集合に刈る
    expect(out.panes.right.cliViews).toEqual(['s2']);
  });

  it('壊れた値は捨てる: 型違い・重複・範囲外のサイズ・タイルと重なる id', () => {
    const out = sanitize({
      version: 2,
      root: leaf('a'),
      panes: {
        right: { id: 'a', open: 'yes', size: 5, sessions: ['s1', 's1', '', 7], cliViews: ['s1', 's1', 'x'] },
        bottom: { id: 'a', size: 999999, sessions: 'nope' },
      },
    })!;
    expect(out.panes.right.open).toBe(false);
    expect(out.panes.right.size).toBe(PANE_MIN_SIZE);
    expect(out.panes.right.sessions).toEqual(['s1']);
    expect(out.panes.right.cliViews).toEqual(['s1']);
    expect(out.panes.bottom.size).toBe(PANE_MAX_SIZE);
    expect(out.panes.bottom.sessions).toEqual([]);
    // id はタイル・ペインを通して一意
    const ids = [...leaves(out.root).map((l) => l.id), ...paneIds(out)];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('adoptSessions / pruneSessions (panes)', () => {
  it('ペインが持っているセッションは、タイルへ引き戻さない', () => {
    const base = appendPaneSession(twoLeaves(), 'right', 's1');
    const out = adoptSessions(base, [{ id: 's1', kind: 'pty' }], 'a');
    expect(out).toBe(base);
  });

  it('どこにも居ないセッションだけをタイルへ入れる', () => {
    const base = appendPaneSession(twoLeaves(), 'bottom', 's1');
    const out = adoptSessions(base, [{ id: 's1', kind: 'pty' }, { id: 's2', kind: 'pty' }], 'a');
    expect(holders(out, 's1')).toEqual(['pane:bottom']);
    expect(holders(out, 's2')).toEqual(['leaf:a']);
  });

  it('生きていないセッションはペインからも落とす (CLI 表示の印ごと)', () => {
    let base = appendPaneSession(twoLeaves(['s0']), 'right', 's1', true);
    base = appendPaneSession(base, 'right', 's2');
    const out = pruneSessions(base, ['s0', 's2']);
    expect(out.panes.right.sessions).toEqual(['s2']);
    expect(out.panes.right.cliViews).toEqual([]);
    expect(holders(out, 's0')).toEqual(['leaf:a']);
  });

  it('落とすものが無ければ同じ参照を返す', () => {
    const base = appendPaneSession(twoLeaves(['s0']), 'right', 's1');
    expect(pruneSessions(base, ['s0', 's1'])).toBe(base);
  });
});

describe('moveSessionTo', () => {
  it('タイル → ペイン: タイルから外れ、隣のタブがアクティブになる', () => {
    const out = moveSessionTo(twoLeaves(['s1', 's2']), 's2', { pane: 'right' });
    expect(holders(out, 's2')).toEqual(['pane:right']);
    const a = leaves(out.root).find((l) => l.id === 'a')!;
    expect(a.sessions).toEqual(['s1']);
    expect(a.activeSession).toBe('s1');
  });

  it('ペイン → タイル: 移した先でアクティブになる', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'right', 's9', true);
    const out = moveSessionTo(base, 's9', { leafId: 'a' });
    expect(holders(out, 's9')).toEqual(['leaf:a']);
    expect(leaves(out.root).find((l) => l.id === 'a')!.activeSession).toBe('s9');
    expect(out.panes.right.cliViews).toEqual([]);
  });

  it('ペイン → ペイン、タイル → タイルも同じ操作', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'right', 's9');
    const toBottom = moveSessionTo(base, 's9', { pane: 'bottom' });
    expect(holders(toBottom, 's9')).toEqual(['pane:bottom']);
    const toB = moveSessionTo(base, 's1', { leafId: 'b' });
    expect(holders(toB, 's1')).toEqual(['leaf:b']);
  });

  it('cli はペインへ移すときの見せ方として残る', () => {
    const out = moveSessionTo(twoLeaves(['s1']), 's1', { pane: 'bottom' }, { cli: true });
    expect(out.panes.bottom.cliViews).toEqual(['s1']);
  });

  it('持ち主がいないセッションも、行き先に入る', () => {
    const out = moveSessionTo(twoLeaves(), 'orphan', { pane: 'right' });
    expect(holders(out, 'orphan')).toEqual(['pane:right']);
  });

  it('何も変わらないときは同じ参照: 既に持っている / 行き先のタイルが無い', () => {
    const base = appendPaneSession(twoLeaves(['s1']), 'right', 's9');
    expect(moveSessionTo(base, 's9', { pane: 'right' })).toBe(base);
    expect(moveSessionTo(base, 's1', { leafId: 'a' })).toBe(base);
    expect(moveSessionTo(base, 's1', { leafId: 'gone' })).toBe(base);
  });

  it('どんな順で動かしても、持ち主は常にちょうど 1 つ', () => {
    const targets: SessionOwner[] = [{ leafId: 'a' }, { leafId: 'b' }, { pane: 'right' }, { pane: 'bottom' }];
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
          for (const side of PANE_SIDES) {
            const pane = layout.panes[side];
            expect(pane.cliViews.every((s) => pane.sessions.includes(s))).toBe(true);
          }
        }
      }
    }
  });
});

describe('新規作成の順序 (養子縁組と所有の主張は、どちらが先でもよい)', () => {
  // サーバーは作成の応答より先に一覧の更新を配る。ペインに作ったセッションは、
  // 作った側が所有を主張する前に adoptSessions がタイルへ入れていることがある。
  const claim = (layout: WorktreeLayout, id: string) => moveSessionTo(layout, id, { pane: 'bottom' });

  it.each([
    ['pty', 'leaf:a'],
    ['sdk', 'leaf:b'], // エージェントのセッションは chat ビューのタイルへ入る
  ] as const)('養子縁組 → 主張 (%s): タイルから外れてペインだけが持つ', (kind, adoptedBy) => {
    const adopted = adoptSessions(twoLeaves(), [{ id: 'new', kind }], null);
    expect(holders(adopted, 'new')).toEqual([adoptedBy]);
    expect(holders(claim(adopted, 'new'), 'new')).toEqual(['pane:bottom']);
  });

  it('主張 → 養子縁組: 養子縁組は何もしない', () => {
    const claimed = claim(twoLeaves(), 'new');
    expect(adoptSessions(claimed, [{ id: 'new', kind: 'pty' }], null)).toBe(claimed);
    expect(holders(claimed, 'new')).toEqual(['pane:bottom']);
  });

  it('既に 2 か所以上が持っている状態からでも、移せば持ち主は 1 つに戻る', () => {
    // 破れた状態を直接作る (appendPaneSession は「足す」だけで、ほかから外さない)
    const broken = appendPaneSession(appendPaneSession(twoLeaves(['s1']), 'right', 's1'), 'bottom', 's1');
    expect(holders(broken, 's1')).toEqual(['leaf:a', 'pane:right', 'pane:bottom']);
    const cases: [SessionOwner, string][] = [
      [{ pane: 'right' }, 'pane:right'],
      [{ pane: 'bottom' }, 'pane:bottom'],
      [{ leafId: 'a' }, 'leaf:a'],
      [{ leafId: 'b' }, 'leaf:b'],
    ];
    for (const [target, expected] of cases) {
      expect(holders(moveSessionTo(broken, 's1', target), 's1')).toEqual([expected]);
    }
  });
});

describe('ペインの開閉とサイズ', () => {
  it('変わらないときは同じ参照を返す (保存の空振りを増やさない)', () => {
    const base = twoLeaves();
    expect(setPaneOpen(base, 'right', false)).toBe(base);
    expect(setPaneSize(base, 'right', PANE_DEFAULT_SIZE.right)).toBe(base);
    expect(removePaneSession(base, 'right', 'nope')).toBe(base);
  });

  it('サイズは下限と上限に収める', () => {
    const base = twoLeaves();
    expect(setPaneSize(base, 'right', 10).panes.right.size).toBe(PANE_MIN_SIZE);
    expect(setPaneSize(base, 'bottom', 1e9).panes.bottom.size).toBe(PANE_MAX_SIZE);
    expect(setPaneSize(base, 'bottom', Number.NaN).panes.bottom.size).toBe(PANE_MIN_SIZE);
  });

  it('開閉は中身 (持っているセッション) に触れない', () => {
    const base = appendPaneSession(twoLeaves(), 'right', 's1', true);
    const opened = setPaneOpen(base, 'right', true);
    const closed = setPaneOpen(opened, 'right', false);
    expect(opened.panes.right.open).toBe(true);
    expect(closed.panes.right.sessions).toEqual(['s1']);
    expect(closed.panes.right.cliViews).toEqual(['s1']);
  });
});
