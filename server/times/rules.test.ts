import { describe, expect, it } from 'vitest';
import { hookResponse, sdkHooks } from './rules.js';

type Out = { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
const hookInput = { hook_event_name: 'UserPromptSubmit', session_id: '', transcript_path: '', cwd: '', prompt: '' } as const;

describe('sdkHooks', () => {
  it('UserPromptSubmit だけ。セッション最初の 1 回は全文、以後はリマインド (インスタンスごと)', async () => {
    const a = sdkHooks();
    expect(Object.keys(a)).toEqual(['UserPromptSubmit']);
    const run = async (h: ReturnType<typeof sdkHooks>) =>
      (await h.UserPromptSubmit![0].hooks[0](hookInput, undefined, { signal: new AbortController().signal })) as Out;
    const first = await run(a);
    const second = await run(a);
    const other = await run(sdkHooks());
    expect(first.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(first.hookSpecificOutput.additionalContext.length).toBeGreaterThan(second.hookSpecificOutput.additionalContext.length);
    expect(second.hookSpecificOutput.additionalContext).toContain('post_report');
    expect(other.hookSpecificOutput.additionalContext).toBe(first.hookSpecificOutput.additionalContext);
  });
});

describe('hookResponse', () => {
  it('管理外のセッション (applied=false) には何も注入しない', () => {
    expect(hookResponse('SessionStart', false)).toEqual({});
    expect(hookResponse('UserPromptSubmit', false)).toEqual({});
  });

  it('SessionStart は全文、UserPromptSubmit は 1 行のリマインド', () => {
    const start = hookResponse('SessionStart', true) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(start.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(start.hookSpecificOutput.additionalContext).toContain('post_report');
    const turn = hookResponse('UserPromptSubmit', true) as { hookSpecificOutput: { additionalContext: string } };
    expect(turn.hookSpecificOutput.additionalContext.length).toBeLessThan(start.hookSpecificOutput.additionalContext.length);
    expect(turn.hookSpecificOutput.additionalContext).toContain('post_report');
  });

  it('他のイベントには応答本文を足さない (Stop を block しない)', () => {
    expect(hookResponse('Stop', true)).toEqual({});
    expect(hookResponse(undefined, true)).toEqual({});
  });
});
