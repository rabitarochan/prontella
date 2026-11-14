import { describe, expect, it } from 'vitest';
import { toolSummary } from './toolSummary.js';

describe('toolSummary', () => {
  it('既知キーが無ければ AskUserQuestion の最初の質問文を使う', () => {
    expect(toolSummary('AskUserQuestion', { questions: [{ question: 'A か B か', options: [] }, { question: 'C?' }] })).toBe('AskUserQuestion: A か B か');
    expect(toolSummary('AskUserQuestion', { questions: [] })).toBe('AskUserQuestion');
    expect(toolSummary('AskUserQuestion', { questions: [{ question: 42 }] })).toBe('AskUserQuestion');
  });

  it('既知キーが優先', () => {
    expect(toolSummary('Bash', { command: 'npm test', questions: [{ question: 'x' }] })).toBe('Bash: npm test');
  });
});
