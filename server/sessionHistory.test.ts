import { describe, expect, it } from 'vitest';
import { isClaudeSessionId } from './claudeSessionId.js';
import { resumeArg } from './hooks.js';
import { checkResumeRequest, historyEvents, humanPrompt } from './sessionHistory.js';

const ID = '0f4c2a1e-7b3d-4c5e-9a6f-123456789abc';

describe('isClaudeSessionId: シェルのコマンドラインに埋める ID の形', () => {
  it('UUID を通す (大文字でもよい)', () => {
    expect(isClaudeSessionId(ID)).toBe(true);
    expect(isClaudeSessionId(ID.toUpperCase())).toBe(true);
  });

  it.each([
    ['空文字', ''],
    ['前後の空白', ` ${ID}`],
    ['末尾の改行', `${ID}\n`],
    ['コマンドの連結', `${ID}; calc`],
    ['コマンド置換', `${ID}$(calc)`],
    ['パイプ', `${ID}|calc`],
    ['引用符', `"${ID}"`],
    ['オプションに見える値', '--dangerously-skip-permissions'],
    ['先頭がハイフン', `-${ID.slice(1)}`],
    ['ハイフン無し', ID.replace(/-/g, '')],
    ['桁が 1 つ多い', `${ID}0`],
    ['16 進でない文字', ID.replace('a', 'g')],
    ['パス', `..\\${ID}`],
  ])('%s は通さない', (_name, value) => {
    expect(isClaudeSessionId(value)).toBe(false);
  });

  it('文字列でないものは通さない (配列ボディが "a,b" に化けるのを防ぐ)', () => {
    expect(isClaudeSessionId([ID])).toBe(false);
    expect(isClaudeSessionId({ toString: () => ID })).toBe(false);
    expect(isClaudeSessionId(undefined)).toBe(false);
    expect(isClaudeSessionId(null)).toBe(false);
    expect(isClaudeSessionId(123)).toBe(false);
  });
});

// claudeCommand そのものは呼ばない — 実際の ~/.prontella/hook-settings.json を書き換える (hooks.ts の注意書き)
describe('resumeArg: claude のコマンドラインに足す --resume', () => {
  it('会話 ID を渡すと --resume を付ける', () => {
    expect(resumeArg(ID)).toBe(` --resume ${ID}`);
  });

  it('ID の形でない値は何も足さない (新しい会話として起動する)', () => {
    for (const bad of [`${ID}; calc`, '--help', '', undefined, null, [ID]]) expect(resumeArg(bad)).toBe('');
  });
});

describe('checkResumeRequest', () => {
  const nobody = () => null;

  it('ID の形でなければ 400', () => {
    expect(checkResumeRequest(`${ID}; calc`, nobody)).toMatchObject({ ok: false, status: 400 });
    expect(checkResumeRequest([ID], nobody)).toMatchObject({ ok: false, status: 400 });
  });

  it('別のタブが開いていれば 409 (同じ会話を 2 か所から書かせない)', () => {
    const result = checkResumeRequest(ID, (id) => (id === ID ? { title: 'Claude Code' } : null));
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(result.ok === false && result.error).toContain('Claude Code');
  });

  it('誰も開いていなければ通す', () => {
    expect(checkResumeRequest(ID, nobody)).toEqual({ ok: true, sessionId: ID });
  });

  it('形が不正な ID では、開いているかを調べにいかない', () => {
    let asked = 0;
    checkResumeRequest('nope', () => {
      asked += 1;
      return null;
    });
    expect(asked).toBe(0);
  });
});

// 実際の記録に出てくる user 行の形 (sessionHistory.ts の humanPrompt のコメントの表と同じ並び)
const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'user',
  uuid: 'u',
  session_id: ID,
  parent_tool_use_id: null,
  message: { role: 'user', content },
  ...extra,
});

describe('humanPrompt: 人が打った指示だけを拾う', () => {
  it('人の指示 (origin: human)', () => {
    expect(humanPrompt(user('ログイン画面を直して', { origin: { kind: 'human' } }))).toEqual({ text: 'ログイン画面を直して', images: 0 });
  });

  it('origin を持たない記録の、普通の文', () => {
    expect(humanPrompt(user('テストを足して'))?.text).toBe('テストを足して');
  });

  it('実行中に送った指示 (isQueuedCommand) も指示', () => {
    expect(humanPrompt(user('ついでに README も', { origin: { kind: 'human' }, isQueuedCommand: true }))?.text).toBe('ついでに README も');
  });

  it('エディターが足したブロックは落とし、指示だけ残す', () => {
    const row = user(
      [
        { type: 'text', text: '<ide_opened_file>The user opened foo.ts</ide_opened_file>' },
        { type: 'text', text: 'この関数を説明して' },
      ],
      { origin: { kind: 'human' } },
    );
    expect(humanPrompt(row)?.text).toBe('この関数を説明して');
  });

  it('画像つきの指示は枚数も返す', () => {
    const row = user([{ type: 'image', source: {} }, { type: 'image', source: {} }, { type: 'text', text: 'この画面です' }]);
    expect(humanPrompt(row)).toEqual({ text: 'この画面です', images: 2 });
  });

  it.each([
    ['圧縮の要約', user('This session is being continued from a previous conversation…', { is_meta: true, isCompactSummary: true })],
    ['中断の印', user('[Request interrupted by user]')],
    ['中断の印 (ブロック)', user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])],
    ['ローカルコマンド', user('<command-name>/usage</command-name>', { isCompletedLocalCommand: true })],
    ['ローカルコマンドの出力', user('<local-command-stdout>ok</local-command-stdout>', { isCompletedLocalCommand: true })],
    ['サブエージェントの報告', user('調査結果です…', { is_meta: true, origin: { kind: 'peer', name: 'Explore' } })],
    ['サブエージェントの報告 (印が無くても origin で落ちる)', user('調査結果です…', { origin: { kind: 'peer' } })],
    ['タスクの完了通知', user('<task-notification>…</task-notification>', { isQueuedCommand: true, origin: { kind: 'task-notification' } })],
    ['印の無い古い記録の完了通知 (タグで落ちる)', user('<task-notification>…</task-notification>')],
    ['system-reminder だけの行', user([{ type: 'text', text: '<system-reminder>…</system-reminder>' }])],
    ['ツールの結果だけの行', user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])],
    ['サブエージェントの中の指示', user('中の指示', { parent_tool_use_id: 'toolu_1' })],
    ['空白だけ', user('   \n ')],
    ['assistant の行', { type: 'assistant', message: { content: [{ type: 'text', text: 'はい' }] } }],
    ['壊れた行', null],
  ])('%s は指示ではない', (_name, row) => {
    expect(humanPrompt(row)).toBeNull();
  });

  it('人が書いた、知らないタグで始まる文は落とさない (HTML を貼った指示など)', () => {
    expect(humanPrompt(user('<div class="x"> を中央に寄せたい'))?.text).toBe('<div class="x"> を中央に寄せたい');
  });
});

describe('historyEvents: 記録 → チャット欄のイベント', () => {
  const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { role: 'assistant', content },
    ...extra,
  });

  it('指示・本文・ツール呼び出し・ツール結果を、記録の順に並べる', () => {
    const events = historyEvents([
      user('一覧を見せて', { origin: { kind: 'human' }, timestamp: '2026-11-19T01:00:00.000Z' }),
      assistant([{ type: 'thinking', thinking: '調べる' }, { type: 'text', text: '見ます' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }]),
      assistant([{ type: 'text', text: 'a.txt があります' }]),
    ]);
    expect(events.map((e) => e.kind)).toEqual(['user', 'thinking', 'assistant', 'tool_use', 'tool_result', 'assistant']);
    expect(events[0]).toMatchObject({ kind: 'user', text: '一覧を見せて', ts: Date.parse('2026-11-19T01:00:00.000Z') });
    expect(events[3]).toMatchObject({ kind: 'tool_use', id: 't1', tool: 'Bash' });
    expect(events[4]).toMatchObject({ kind: 'tool_result', toolUseId: 't1', text: 'a.txt', isError: false });
  });

  it('サブエージェントの中のやり取りは載せない', () => {
    const events = historyEvents([
      user('調べて'),
      assistant([{ type: 'tool_use', id: 'task1', name: 'Agent', input: {} }]),
      user('子への指示', { parent_tool_use_id: 'task1' }),
      assistant([{ type: 'text', text: '子の返事' }], { parent_tool_use_id: 'task1' }),
      user([{ type: 'tool_result', tool_use_id: 'task1', content: '子の報告' }]),
    ]);
    expect(events.map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result']);
  });

  it('機械が差し込んだ行は指示として出さない', () => {
    const events = historyEvents([
      user('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }),
      user('続けて', { origin: { kind: 'human' } }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'user', text: '続けて' });
  });

  it('時刻の無い行は 0、壊れた行は飛ばす', () => {
    const events = historyEvents([null, 'x', 42, user('はい')]);
    expect(events).toEqual([{ kind: 'user', text: 'はい', ts: 0 }]);
  });

  it('長い会話は新しい側の 500 件だけ残す', () => {
    const rows = Array.from({ length: 620 }, (_, i) => user(`指示 ${i}`));
    const events = historyEvents(rows);
    expect(events).toHaveLength(500);
    expect(events[0]).toMatchObject({ text: '指示 120' });
    expect(events.at(-1)).toMatchObject({ text: '指示 619' });
  });
});
