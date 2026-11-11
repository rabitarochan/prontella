import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstSentence, PtyCapture, readNewBlocks } from './capture.js';
import { TimelineStore, type Report } from './store.js';

// トランスクリプトの 1 行。形は 2026-11-10 に claude 2.1.322 の実ファイルで確認した
const line = (over: Record<string, unknown>) => JSON.stringify({ type: 'assistant', timestamp: new Date(2000).toISOString(), ...over }) + '\n';
const text = (t: string, over: Record<string, unknown> = {}) => line({ message: { content: [{ type: 'text', text: t }] }, ...over });
// 実測 (2026-11-11): --thinking-display summarized で起動すると thinking に要約が入る (既定は空文字)
const thinking = (t: string) => line({ message: { content: [{ type: 'thinking', thinking: t }] } });
const texts = (r: { blocks: { type: string; text: string }[] }) => r.blocks.map((b) => `${b.type}:${b.text}`);

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontella-capture-'));
  file = path.join(dir, 't.jsonl');
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('readNewBlocks', () => {
  it('リードの思考と本文だけを拾い、書きかけの行は次回に回す', () => {
    expect(readNewBlocks(file, 0, 0)).toEqual({ blocks: [], offset: 0 }); // まだ無い
    fs.writeFileSync(
      file,
      text('調べます') +
        line({ message: { content: [{ type: 'thinking', thinking: '' }, { type: 'thinking', thinking: 'x' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: '  ' }] } }) +
        text('子の本文', { isSidechain: true }) +
        line({ type: 'user', message: { content: [{ type: 'text', text: '指示' }] } }) +
        'not json\n' +
        text('途中').slice(0, -5),
    );
    const first = readNewBlocks(file, 0, 0);
    expect(texts(first)).toEqual(['text:調べます', 'thinking:x']);
    // offset はバイト位置 (文字数ではない)
    fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file).subarray(0, first.offset), Buffer.from(text('途中') + text('終わり'))]));
    expect(texts(readNewBlocks(file, first.offset, 0))).toEqual(['text:途中', 'text:終わり']);
  });

  it('since より前の行 (resume で複製された履歴) は捨て、切り詰められたら頭から読む', () => {
    fs.writeFileSync(file, text('古い', { timestamp: new Date(1000).toISOString() }) + text('新しい'));
    expect(texts(readNewBlocks(file, 0, 2000))).toEqual(['text:新しい']);
    expect(texts(readNewBlocks(file, 99_999, 2000))).toEqual(['text:新しい']);
  });
});

describe('firstSentence', () => {
  it('最初の段落の最初の 1 文を返す (ファイル名の . では切らない)', () => {
    expect(firstSentence("I need to open calc.js first, so I'm looking for it. Then I will read it.\n\nNext")).toBe("I need to open calc.js first, so I'm looking for it.");
    expect(firstSentence('まず stats.js を読んでみよう。次に直す。')).toBe('まず stats.js を読んでみよう。');
    expect(firstSentence('no terminator here\nsecond line')).toBe('no terminator here');
    expect(firstSentence('  \n')).toBe('');
  });
});

describe('PtyCapture', () => {
  const setup = () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const store = new TimelineStore(':memory:');
    const session = { cwd: 'C:\\w\\a', kind: 'pty' as const, title: 'Claude', idle: false };
    let alive = true;
    const capture = new PtyCapture({ store, onReport: () => {} }, () => (alive ? session : null), 1000);
    const hook = (event: string, over: Record<string, unknown> = {}) => capture.onHook('t1', { hook_event_name: event, transcript_path: file, ...over });
    const posts = () => store.list().reverse().map((r: Report) => `${r.state}:${r.done}`);
    return { session, hook, posts, kill: () => (alive = false) };
  };

  it('指示 → 途中経過 → 完了の順に流れ、最後の本文だけ done になる (実測シーケンス)', () => {
    const { session, hook, posts } = setup();
    hook('UserPromptSubmit', { prompt: ' a と b を読んで ' });
    fs.writeFileSync(file, text('まず a を読みます'));
    hook('PreToolUse'); // 本文は発火の後に書かれるので、この時点では拾わない
    expect(posts()).toEqual(['instruction:a と b を読んで']);
    hook('PostToolUse');
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['instruction:a と b を読んで', 'working:まず a を読みます']);

    fs.appendFileSync(file, text('a は 42 でした。次に b を読みます'));
    hook('PreToolUse');
    vi.advanceTimersByTime(900);
    // Stop は待ち直す: 直前のタイマーで読むと、まだ書かれていない最終本文を取りこぼす
    session.idle = true;
    hook('Stop');
    vi.advanceTimersByTime(900);
    expect(posts()).toHaveLength(2);
    fs.appendFileSync(file, text('両方読みました'));
    vi.advanceTimersByTime(100);
    expect(posts()).toEqual(['instruction:a と b を読んで', 'working:まず a を読みます', 'working:a は 42 でした。次に b を読みます', 'done:両方読みました']);
  });

  it('思考があれば最初の 1 文を出し、思考の後の本文はターン最後のものだけ報告にする', () => {
    const { session, hook, posts } = setup();
    hook('UserPromptSubmit', { prompt: '直して' });
    fs.writeFileSync(file, thinking('Sort compares as strings, so the median is wrong. I will fix it.') + text('修正を入れたので確認します') + thinking('The fix works. Now reporting.'));
    hook('PostToolUse');
    vi.advanceTimersByTime(1000);
    // 思考の後の本文「修正を入れたので確認します」は、次の思考が来たので出さない
    expect(posts()).toEqual(['instruction:直して', 'working:Sort compares as strings, so the median is wrong.', 'working:The fix works.']);
    fs.appendFileSync(file, text('直しました'));
    session.idle = true;
    hook('Stop');
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['instruction:直して', 'working:Sort compares as strings, so the median is wrong.', 'working:The fix works.', 'done:直しました']);
  });

  it('子が走っている間のリードの Stop は done にせず、完了通知は指示として載せない', () => {
    const { session, hook, posts } = setup();
    hook('UserPromptSubmit', { prompt: '調べて' });
    hook('Stop'); // background_tasks に running の子 = セッションは busy のまま
    fs.writeFileSync(file, text('起動しました'));
    vi.advanceTimersByTime(1000);
    hook('PreToolUse', { agent_id: 'child' }); // 子のイベントでは読まない
    hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>x</task-id>' });
    session.idle = true;
    hook('Stop');
    fs.appendFileSync(file, text('結果は 42 です'));
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['instruction:調べて', 'working:起動しました', 'done:結果は 42 です']);
  });

  it('本文を読み終えた後に idle になっても、最後の途中経過を done に格上げする', () => {
    const { session, hook, posts } = setup();
    hook('UserPromptSubmit', { prompt: 'やって' });
    fs.writeFileSync(file, text('終わりました'));
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['instruction:やって', 'working:終わりました']);
    session.idle = true;
    hook('Stop');
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['instruction:やって', 'done:終わりました']);
  });

  it('既存の履歴 (resume) は流さず、消えたセッションには何も書かない', () => {
    const { hook, posts, kill } = setup();
    fs.writeFileSync(file, text('前回の報告'));
    hook('SessionStart');
    fs.appendFileSync(file, text('今回の報告'));
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['working:今回の報告']);
    kill();
    fs.appendFileSync(file, text('届かない'));
    hook('PreToolUse');
    vi.advanceTimersByTime(1000);
    expect(posts()).toEqual(['working:今回の報告']);
  });
});
