import { describe, expect, it } from 'vitest';
import type { Report } from '../types';
import { groupByWorktree } from './timesStore';

function report(over: Partial<Report>): Report {
  return { id: 0, term: 't', cwd: 'C:\\w\\a', ts: 0, state: 'working', done: '', next: '', decision: '', blocker: '', ...over };
}

describe('groupByWorktree', () => {
  it('cwd ごとに畳み、最新を latest に、カラムは最初の投稿が古い順', () => {
    const groups = groupByWorktree([
      report({ id: 4, ts: 40, cwd: 'C:\\w\\b' }),
      report({ id: 3, ts: 30, cwd: 'c:/w/a/', decision: 'A か B か' }),
      report({ id: 2, ts: 20, cwd: 'C:\\w\\a' }),
      report({ id: 1, ts: 10, cwd: 'C:\\w\\c' }),
    ]);
    expect(groups.map((g) => g.latest.id)).toEqual([1, 3, 4]);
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
    expect(after.map((g) => Boolean(g.latest.decision))).toEqual([false, false]);
  });
});
