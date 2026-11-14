import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { timelineDbPath, TimelineStore, type ReportInput } from './store.js';

function input(over: Partial<ReportInput> = {}): ReportInput {
  return { term: 't1', cwd: 'C:\\w\\a', kind: 'pty', title: 'Claude Code', state: 'working', done: 'x', ...over };
}

describe('TimelineStore', () => {
  it('kind / title の無い旧スキーマの DB を開くと列が足され、旧行は空文字で読める', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontella-timeline-'));
    const file = path.join(dir, 'timeline.db');
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE reports (id INTEGER PRIMARY KEY AUTOINCREMENT, term TEXT NOT NULL, cwd TEXT NOT NULL, ts INTEGER NOT NULL,
        state TEXT NOT NULL, done TEXT NOT NULL, next TEXT NOT NULL, decision TEXT NOT NULL, blocker TEXT NOT NULL);
      INSERT INTO reports (term, cwd, ts, state, done, next, decision, blocker) VALUES ('old', 'C:\\w\\a', 1, 'working', 'legacy', '', '', '');
    `);
    legacy.close();
    const store = new TimelineStore(file);
    store.insert(input({ done: 'new', kind: 'sdk', title: 'Claude Agent' }), 2);
    // 旧列 (next / decision / blocker) は読み出さない
    expect(store.list()).toEqual([
      { id: 2, term: 't1', cwd: 'C:\\w\\a', kind: 'sdk', title: 'Claude Agent', ts: 2, state: 'working', done: 'new' },
      { id: 1, term: 'old', cwd: 'C:\\w\\a', kind: '', title: '', ts: 1, state: 'working', done: 'legacy' },
    ]);
    store.close();
    // 2 回目のオープンでも ADD COLUMN が重複しない
    const again = new TimelineStore(file);
    expect(again.list()).toHaveLength(2);
    again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('insert は id と ts を付けて返し、list は新しい順に返す', () => {
    const store = new TimelineStore(':memory:');
    const a = store.insert(input({ done: 'first' }), 1000);
    const b = store.insert(input({ done: 'second', cwd: 'C:\\w\\b' }), 2000);
    expect(a.id).toBe(1);
    expect(b.ts).toBe(2000);
    expect(store.list().map((r) => r.done)).toEqual(['second', 'first']);
    store.close();
  });

  it('cwd フィルターと limit が効く', () => {
    const store = new TimelineStore(':memory:');
    store.insert(input({ done: '1' }), 1);
    store.insert(input({ done: '2' }), 2);
    store.insert(input({ done: '3', cwd: 'C:\\w\\b' }), 3);
    expect(store.list({ cwd: 'C:\\w\\a' }).map((r) => r.done)).toEqual(['2', '1']);
    expect(store.list({ limit: 1 }).map((r) => r.done)).toEqual(['3']);
    // limit 0 / 負数は 1 件に丸める (SQL に 0 を渡すと空になる)
    expect(store.list({ limit: 0 })).toHaveLength(1);
    store.close();
  });

  it('markDone は working だけを done にし、それ以外と未知の id は null', () => {
    const store = new TimelineStore(':memory:');
    const w = store.insert(input(), 1);
    const i = store.insert(input({ state: 'instruction' }), 2);
    expect(store.markDone(w.id)).toMatchObject({ id: w.id, state: 'done', done: 'x' });
    expect(store.markDone(w.id)).toBeNull();
    expect(store.markDone(i.id)).toBeNull();
    expect(store.markDone(999)).toBeNull();
    expect(store.list().map((r) => r.state)).toEqual(['instruction', 'done']);
    store.close();
  });

  it('同一 ts でも id の降順で安定する', () => {
    const store = new TimelineStore(':memory:');
    store.insert(input({ done: 'a' }), 5);
    store.insert(input({ done: 'b' }), 5);
    expect(store.list().map((r) => r.done)).toEqual(['b', 'a']);
    store.close();
  });
});

describe('timelineDbPath', () => {
  it('旧称 times.db を付随ファイルごと timeline.db に引き継ぎ、既に timeline.db があれば触らない', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontella-timeline-'));
    try {
      fs.writeFileSync(path.join(dir, 'times.db'), 'db');
      fs.writeFileSync(path.join(dir, 'times.db-wal'), 'wal');
      expect(timelineDbPath(dir)).toBe(path.join(dir, 'timeline.db'));
      expect(fs.readdirSync(dir).sort()).toEqual(['timeline.db', 'timeline.db-wal']);
      expect(fs.readFileSync(path.join(dir, 'timeline.db'), 'utf8')).toBe('db');
      // 2 回目以降: 新しい名前が正。後から旧名のファイルが現れても上書きしない
      fs.writeFileSync(path.join(dir, 'times.db'), 'stale');
      timelineDbPath(dir);
      expect(fs.readFileSync(path.join(dir, 'timeline.db'), 'utf8')).toBe('db');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});