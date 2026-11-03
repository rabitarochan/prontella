import { describe, expect, it } from 'vitest';
import { hookResponse } from './rules.js';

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
