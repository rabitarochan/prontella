import { describe, expect, it } from 'vitest';
import { modeSteps, rowEvents } from './ptyChat.js';

describe('rowEvents', () => {
  it('turns an assistant row into text and tool_use events, dropping the empty thinking block', () => {
    // 実測: トランスクリプトの thinking ブロックは中身が空
    const row = {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: '調べます。' },
          { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.ts' } },
        ],
      },
    };
    expect(rowEvents(row, 1)).toEqual([
      { kind: 'assistant', text: '調べます。', ts: 1 },
      { kind: 'tool_use', id: 'tu1', tool: 'Read', input: { file_path: 'a.ts' }, ts: 1 },
    ]);
  });

  it('turns a tool_result row into a tool_result event', () => {
    const row = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'ok' }], is_error: true }] } };
    expect(rowEvents(row, 2)).toEqual([{ kind: 'tool_result', toolUseId: 'tu1', text: 'ok', isError: true, ts: 2 }]);
  });

  it('turns a compact_boundary row into a compact event', () => {
    // 実測 (2026-11-16、claude 2.1.322): /compact のあとにトランスクリプトへ書かれる行
    const row = {
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      isMeta: false,
      level: 'info',
      compactMetadata: { trigger: 'manual', preTokens: 33278, durationMs: 4715, postTokens: 13727, cumulativeDroppedTokens: 19551 },
    };
    expect(rowEvents(row, 4)).toEqual([
      { kind: 'compact', trigger: 'manual', preTokens: 33278, postTokens: 13727, durationMs: 4715, ts: 4 },
    ]);
  });

  it('ignores other system rows and a compact_boundary row without usable metadata', () => {
    // 実測: 会話が空のまま /compact すると local_command の行だけが書かれる (境界は無い)
    expect(rowEvents({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Not enough messages to compact.</local-command-stdout>' }, 5)).toEqual([]);
    expect(rowEvents({ type: 'system', subtype: 'compact_boundary' }, 5)).toEqual([]);
  });

  it('ignores the typed prompt (the hook supplies it) and non-message rows', () => {
    expect(rowEvents({ type: 'user', message: { content: 'こんにちは' } }, 3)).toEqual([]);
    expect(rowEvents({ type: 'user', message: { content: [{ type: 'text', text: 'こんにちは' }] } }, 3)).toEqual([]);
    expect(rowEvents({ type: 'queue-operation' }, 3)).toEqual([]);
  });
});

describe('modeSteps', () => {
  // 実測: Shift+Tab は default → acceptEdits → plan → auto → default と巡回する
  it('counts Shift+Tab presses along the TUI cycle', () => {
    expect(modeSteps('default', 'plan')).toBe(2);
    expect(modeSteps('auto', 'default')).toBe(1);
    expect(modeSteps('plan', 'plan')).toBe(0);
  });

  it('refuses when the current mode is unknown or outside the cycle', () => {
    expect(modeSteps(null, 'plan')).toBeNull();
    expect(modeSteps('bypassPermissions', 'plan')).toBeNull();
  });
});
