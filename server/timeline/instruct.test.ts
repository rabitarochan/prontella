import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../pty.js';
import { pickTarget, promptBytes } from './instruct.js';

const s = (id: string, status: SessionInfo['status'], lastOutputAt: number, kind: SessionInfo['kind'] = 'pty'): SessionInfo => ({
  id,
  cwd: 'C:\\w\\a',
  title: id,
  kind,
  status,
  claudeDetected: status !== 'shell',
  createdAt: 0,
  lastOutputAt,
  statusSince: 0,
  activity: null,
});

describe('pickTarget', () => {
  it('idle だけが候補。busy / waiting / shell は選ばない', () => {
    expect(pickTarget([])).toBeNull();
    expect(pickTarget([s('b', 'busy', 9), s('w', 'waiting', 9), s('sh', 'shell', 9)])).toBeNull();
    expect(pickTarget([s('b', 'busy', 9), s('i', 'idle', 1)])?.id).toBe('i');
  });

  it('idle が複数なら最後に出力のあったもの (kind は問わない)', () => {
    expect(pickTarget([s('old', 'idle', 1), s('new', 'idle', 5, 'sdk'), s('mid', 'idle', 3)])?.id).toBe('new');
  });
});

describe('promptBytes', () => {
  it('bracketed paste が on なら包み、常に \\r で送信する', () => {
    expect(promptBytes('a\nb', true)).toBe('\x1b[200~a\nb\x1b[201~\r');
    expect(promptBytes('a', false)).toBe('a\r');
  });
});
