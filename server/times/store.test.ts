import { describe, expect, it } from 'vitest';
import { TimesStore, type ReportInput } from './store.js';

function input(over: Partial<ReportInput> = {}): ReportInput {
  return { term: 't1', cwd: 'C:\\w\\a', state: 'working', done: 'x', next: '', decision: '', blocker: '', ...over };
}

describe('TimesStore', () => {
  it('insert は id と ts を付けて返し、list は新しい順に返す', () => {
    const store = new TimesStore(':memory:');
    const a = store.insert(input({ done: 'first' }), 1000);
    const b = store.insert(input({ done: 'second', cwd: 'C:\\w\\b' }), 2000);
    expect(a.id).toBe(1);
    expect(b.ts).toBe(2000);
    expect(store.list().map((r) => r.done)).toEqual(['second', 'first']);
    store.close();
  });

  it('cwd フィルターと limit が効く', () => {
    const store = new TimesStore(':memory:');
    store.insert(input({ done: '1' }), 1);
    store.insert(input({ done: '2' }), 2);
    store.insert(input({ done: '3', cwd: 'C:\\w\\b' }), 3);
    expect(store.list({ cwd: 'C:\\w\\a' }).map((r) => r.done)).toEqual(['2', '1']);
    expect(store.list({ limit: 1 }).map((r) => r.done)).toEqual(['3']);
    // limit 0 / 負数は 1 件に丸める (SQL に 0 を渡すと空になる)
    expect(store.list({ limit: 0 })).toHaveLength(1);
    store.close();
  });

  it('同一 ts でも id の降順で安定する', () => {
    const store = new TimesStore(':memory:');
    store.insert(input({ done: 'a' }), 5);
    store.insert(input({ done: 'b' }), 5);
    expect(store.list().map((r) => r.done)).toEqual(['b', 'a']);
    store.close();
  });
});
