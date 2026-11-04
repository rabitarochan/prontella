import { describe, expect, it } from 'vitest';
import type { Report } from '../types';
import { groupByWorktree, useTimes } from './timesStore';

function report(over: Partial<Report>): Report {
  return { id: 0, term: 't', cwd: 'C:\\w\\a', kind: 'pty', title: 't', resolvedAt: 0, ts: 0, state: 'working', done: '', next: '', decision: '', blocker: '', ...over };
}

describe('useTimes.add', () => {
  it('新規は先頭に積み、同じ id は差し替える (順は保つ)', () => {
    useTimes.setState({ reports: [report({ id: 2, ts: 20 }), report({ id: 1, ts: 10, decision: 'x' })], loaded: true });
    useTimes.getState().add(report({ id: 3, ts: 30 }));
    useTimes.getState().add(report({ id: 1, ts: 10, decision: 'x', resolvedAt: 99 }));
    expect(useTimes.getState().reports.map((r) => [r.id, r.resolvedAt])).toEqual([
      [3, 0],
      [2, 0],
      [1, 99],
    ]);
  });
});

describe('groupByWorktree', () => {
  it('cwd ごとに畳み、最新を latest に、カラムは最初の投稿が古い順', () => {
    const groups = groupByWorktree([
      report({ id: 4, ts: 40, cwd: 'C:\\w\\b' }),
      report({ id: 3, ts: 30, cwd: 'c:/w/a/', decision: 'A か B か' }),
      report({ id: 2, ts: 20, cwd: 'C:\\w\\a' }),
      report({ id: 1, ts: 10, cwd: 'C:\\w\\c' }),
    ]);
    expect(groups.map((g) => g.latest?.id)).toEqual([1, 3, 4]);
    // パス表記の揺れ (区切り・末尾スラッシュ・大文字小文字) は同じ worktree
    expect(groups[1].history.map((r) => r.id)).toEqual([3, 2]);
  });

  it('新しい投稿が来てもカラムの順は変わらない (判断待ちは latest だけで見る)', () => {
    const before = groupByWorktree([report({ id: 2, ts: 20, cwd: 'C:\\w\\b', decision: 'old' }), report({ id: 1, ts: 10, cwd: 'C:\\w\\a' })]);
    const after = groupByWorktree([
      report({ id: 3, ts: 30, cwd: 'C:\\w\\b' }),
      report({ id: 2, ts: 20, cwd: 'C:\\w\\b', decision: 'old' }),
      report({ id: 1, ts: 10, cwd: 'C:\\w\\a' }),
    ]);
    expect(before.map((g) => g.cwd)).toEqual(['C:\\w\\a', 'C:\\w\\b']);
    expect(after.map((g) => g.cwd)).toEqual(['C:\\w\\a', 'C:\\w\\b']);
    expect(after.map((g) => Boolean(g.latest?.decision))).toEqual([false, false]);
  });

  it('投稿の無い worktree も生きたセッションがあれば空カラムになり、開始時刻で並ぶ', () => {
    const groups = groupByWorktree(
      [report({ id: 1, ts: 20, cwd: 'C:\\w\\a' })],
      [
        { cwd: 'C:\\w\\new', since: 30 },
        { cwd: 'c:/w/a', since: 5 }, // 投稿のある worktree のセッションはカラムを増やさず、順も投稿で決まる
        { cwd: 'C:\\w\\old', since: 10 },
      ],
    );
    expect(groups.map((g) => [g.cwd, g.latest?.id ?? null, g.history.length])).toEqual([
      ['C:\\w\\old', null, 0],
      ['C:\\w\\a', 1, 1],
      ['C:\\w\\new', null, 0],
    ]);
  });
});
