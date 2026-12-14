import { describe, expect, it } from 'vitest';
import { cliPort, parseArgs, settled } from './cli.js';

describe('parseArgs', () => {
  it('値を取るオプションとフラグを位置引数から外す', () => {
    expect(parseArgs(['read', 'ab12cd34', '--lines', '50', '--port', '4000'])).toEqual({
      positional: ['read', 'ab12cd34'],
      options: { lines: '50', port: '4000' },
    });
    expect(parseArgs(['ls', '--json'])).toEqual({ positional: ['ls'], options: { json: true } });
    expect(parseArgs(['send', 'ab12cd34', 'npm', 'test'])).toEqual({ positional: ['send', 'ab12cd34', 'npm', 'test'], options: {} });
  });
});

describe('cliPort', () => {
  it('--port > MORI_PORT > config.json > 3711', () => {
    expect(cliPort('4000', { MORI_PORT: '5000' }, 6000)).toBe(4000);
    expect(cliPort(undefined, { MORI_PORT: '5000' }, 6000)).toBe(5000);
    expect(cliPort(undefined, {}, 6000)).toBe(6000);
    expect(cliPort(undefined, { MORI_PORT: '' }, undefined)).toBe(3711);
  });

  it('ポート番号でなければエラー', () => {
    expect(() => cliPort('abc', {}, undefined)).toThrow('abc');
    expect(() => cliPort(undefined, { MORI_PORT: '70000' }, undefined)).toThrow('70000');
  });
});

describe('settled', () => {
  const now = 100_000;
  it.each([
    ['実行中は出力が止まっていても待つ', 'busy', now - 60_000, false],
    ['送った直後 (エコーが出たばかり) は待つ', 'idle', now - 100, false],
    ['待機中で 2 秒静か', 'idle', now - 2000, true],
    ['確認待ちで 2 秒静か', 'waiting', now - 5000, true],
    ['シェルのコマンドが出力中', 'shell', now - 500, false],
    ['シェルが 2 秒静か', 'shell', now - 3000, true],
  ])('%s', (_label, status, lastOutputAt, want) => {
    expect(settled({ status, lastOutputAt }, now)).toBe(want);
  });
});
