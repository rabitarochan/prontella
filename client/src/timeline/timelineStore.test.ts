import { describe, expect, it } from 'vitest';
import type { Report } from '../types';
import { groupByWorktree, splitThreads, useTimeline } from './timelineStore';

function report(over: Partial<Report>): Report {
  return { id: 0, term: 't', cwd: 'C:\\w\\a', kind: 'pty', title: 't', ts: 0, state: 'working', done: '', ...over };
}

describe('useTimeline.add', () => {
  it('新規は先頭に積み、同じ id は差し替える (順は保つ)', () => {
    useTimeline.setState({ reports: [report({ id: 2, ts: 20 }), report({ id: 1, ts: 10 })], loaded: true });
    useTimeline.getState().add(report({ id: 3, ts: 30 }));
    useTimeline.getState().add(report({ id: 1, ts: 10, state: 'done' })); // 途中経過 → 完了報告の格上げ
    expect(useTimeline.getState().reports.map((r) => [r.id, r.state])).toEqual([
      [3, 'working'],
      [2, 'working'],
      [1, 'done'],
    ]);
  });
});

describe('groupByWorktree', () => {
  it('cwd ごとに畳み、最新を latest に、カラムは最初の投稿が古い順', () => {
    const groups = groupByWorktree([
      report({ id: 4, ts: 40, cwd: 'C:\\w\\b' }),
      report({ id: 3, ts: 30, cwd: 'c:/w/a/' }),
      report({ id: 2, ts: 20, cwd: 'C:\\w\\a' }),
      report({ id: 1, ts: 10, cwd: 'C:\\w\\c' }),
    ]);
    expect(groups.map((g) => g.latest?.id)).toEqual([1, 3, 4]);
    // パス表記の揺れ (区切り・末尾スラッシュ・大文字小文字) は同じ worktree
    expect(groups[1].history.map((r) => r.id)).toEqual([3, 2]);
  });

  it('新しい投稿が来てもカラムの順は変わらない', () => {
    const before = groupByWorktree([report({ id: 2, ts: 20, cwd: 'C:\\w\\b' }), report({ id: 1, ts: 10, cwd: 'C:\\w\\a' })]);
    const after = groupByWorktree([
      report({ id: 3, ts: 30, cwd: 'C:\\w\\b' }),
      report({ id: 2, ts: 20, cwd: 'C:\\w\\b' }),
      report({ id: 1, ts: 10, cwd: 'C:\\w\\a' }),
    ]);
    expect(before.map((g) => g.cwd)).toEqual(['C:\\w\\a', 'C:\\w\\b']);
    expect(after.map((g) => g.cwd)).toEqual(['C:\\w\\a', 'C:\\w\\b']);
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

describe('splitThreads', () => {
  it('同じ worktree で並走するセッションの投稿は、それぞれ自分の指示に付く', () => {
    const threads = splitThreads([
      report({ id: 6, term: 'a', state: 'done' }),
      report({ id: 5, term: 'b', state: 'working' }),
      report({ id: 4, term: 'a', state: 'working' }),
      report({ id: 3, term: 'b', state: 'instruction' }),
      report({ id: 2, term: 'a', state: 'instruction' }),
      report({ id: 1, term: 'b', state: 'done' }),
    ]);
    expect(threads.map((t) => [t.instruction?.id ?? null, t.posts.map((r) => r.id)])).toEqual([
      [3, [5]],
      [2, [6, 4]],
      [null, [1]],
    ]);
  });

  it('新しい順の投稿を指示ごとに切る。指示より前の投稿は指示なしのまとまり', () => {
    const threads = splitThreads([
      report({ id: 6, state: 'working' }),
      report({ id: 5, state: 'instruction' }),
      report({ id: 4, state: 'done' }),
      report({ id: 3, state: 'working' }),
      report({ id: 2, state: 'instruction' }),
      report({ id: 1, state: 'done' }),
    ]);
    expect(threads.map((t) => [t.instruction?.id ?? null, t.posts.map((r) => r.id)])).toEqual([
      [5, [6]],
      [2, [4, 3]],
      [null, [1]],
    ]);
    // 送った直後 (まだ投稿なし) も 1 つのまとまり
    expect(splitThreads([report({ id: 1, state: 'instruction' })])).toEqual([{ instruction: expect.objectContaining({ id: 1 }), posts: [] }]);
    expect(splitThreads([])).toEqual([]);
  });
});