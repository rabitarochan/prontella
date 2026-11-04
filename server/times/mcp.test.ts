import { describe, expect, it } from 'vitest';
import { postReport } from './mcp.js';
import { TimesStore, type Report } from './store.js';

describe('postReport', () => {
  it('cwd が無い (管理外セッション) ならツールエラーで保存しない', () => {
    const store = new TimesStore(':memory:');
    const seen: Report[] = [];
    const out = postReport({ store, onReport: (r) => seen.push(r) }, 'nope', null, { state: 'working', done: 'x' });
    expect(out.isError).toBe(true);
    expect(store.list()).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('保存して onReport に渡す。省略した項目は空文字', () => {
    const store = new TimesStore(':memory:');
    const seen: Report[] = [];
    const out = postReport({ store, onReport: (r) => seen.push(r) }, 'abcd1234', { cwd: 'C:\\w\\a', kind: 'pty', title: '✳ 作業中' }, { state: 'done', done: 'まとめ', next: '次' });
    expect(out.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ term: 'abcd1234', cwd: 'C:\\w\\a', kind: 'pty', title: '✳ 作業中', state: 'done', done: 'まとめ', next: '次', decision: '', blocker: '' });
    expect(store.list()[0].id).toBe(seen[0].id);
    expect((out.content[0] as { text: string }).text).toContain(`#${seen[0].id}`);
  });
});
