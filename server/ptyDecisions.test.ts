import { describe, expect, it } from 'vitest';
import { DECISION_TIMEOUT_SEC, closedByInterrupt, decisionResponse, settlesDecision } from './ptyDecisions.js';

const decisionOf = (body: object) => (body as { hookSpecificOutput: { hookEventName: string; decision: Record<string, unknown> } }).hookSpecificOutput.decision;

describe('decisionResponse', () => {
  const questions = [{ question: '好きな色は?', options: [{ label: '赤' }, { label: '青' }] }];

  it('answers AskUserQuestion through updatedInput.answers', () => {
    const body = decisionResponse('AskUserQuestion', { questions }, 'allow', { '好きな色は?': '青' });
    expect(body).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { questions, answers: { '好きな色は?': '青' } } },
      },
    });
  });

  it('echoes the plan input on approval (allow without updatedInput is ignored by the CLI)', () => {
    const input = { plan: '1. やる', planFilePath: 'p.md' };
    expect(decisionOf(decisionResponse('ExitPlanMode', input, 'allow'))).toEqual({
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }],
    });
    expect(decisionOf(decisionResponse('ExitPlanMode', input, 'allow', undefined, 'auto'))).toEqual({
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'setMode', mode: 'auto', destination: 'session' }],
    });
  });

  it('allows a plain tool bare, and returns the suggestions only for "always"', () => {
    const suggestions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
    const input = { command: 'New-Item a.txt' };
    expect(decisionOf(decisionResponse('PowerShell', input, 'allow', undefined, undefined, undefined, suggestions))).toEqual({ behavior: 'allow' });
    expect(decisionOf(decisionResponse('PowerShell', input, 'always', undefined, undefined, undefined, suggestions))).toEqual({ behavior: 'allow', updatedPermissions: suggestions });
  });

  it('sends the note back as the deny message', () => {
    expect(decisionOf(decisionResponse('ExitPlanMode', {}, 'deny', undefined, undefined, '手順 3 は不要'))).toEqual({ behavior: 'deny', message: '手順 3 は不要' });
    expect(decisionOf(decisionResponse('AskUserQuestion', {}, 'deny')).message).toBeTruthy();
  });
});

describe('closedByInterrupt', () => {
  // 実測: Esc は保留から数秒〜数分で切れ、hook の timeout はちょうど上限で切れる (どちらも応答なしの切断)
  it('tells an Esc from the hook timing out by how long it was held', () => {
    expect(closedByInterrupt(10_000)).toBe(true);
    expect(closedByInterrupt(DECISION_TIMEOUT_SEC * 1000)).toBe(false);
  });
});

describe('settlesDecision', () => {
  // 実測: 端末側で答えると保留中の接続は切れず、PostToolUse → Stop が来る
  it('settles on the tool finishing or the turn ending', () => {
    expect(settlesDecision({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' }, 'AskUserQuestion')).toBe(true);
    expect(settlesDecision({ hook_event_name: 'Stop' }, 'ExitPlanMode')).toBe(true);
    expect(settlesDecision({ hook_event_name: 'UserPromptSubmit' }, 'ExitPlanMode')).toBe(true);
  });

  it('keeps waiting through the dialog own events, parallel tools and child events', () => {
    expect(settlesDecision({ hook_event_name: 'Notification' }, 'AskUserQuestion')).toBe(false);
    expect(settlesDecision({ hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion' }, 'AskUserQuestion')).toBe(false);
    expect(settlesDecision({ hook_event_name: 'PostToolUse', tool_name: 'Read' }, 'AskUserQuestion')).toBe(false);
    expect(settlesDecision({ hook_event_name: 'Stop', agent_id: 'child' }, 'AskUserQuestion')).toBe(false);
  });
});
