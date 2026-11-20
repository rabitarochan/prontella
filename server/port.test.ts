import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, resolvePort } from './port.js';

describe('resolvePort', () => {
  it('--port > PORT > config.json > 既定 の順で決まる', () => {
    expect(resolvePort('4000', '5000', 6000)).toEqual({ port: 4000, source: 'cli' });
    expect(resolvePort(undefined, '5000', 6000)).toEqual({ port: 5000, source: 'env' });
    expect(resolvePort(undefined, undefined, 6000)).toEqual({ port: 6000, source: 'config' });
    expect(resolvePort(undefined, undefined, undefined)).toEqual({ port: DEFAULT_PORT, source: 'default' });
  });

  it('空文字と null は「指定なし」として次へ進む', () => {
    expect(resolvePort('', '', null)).toEqual({ port: DEFAULT_PORT, source: 'default' });
  });

  it('config.json の文字列の数字も受ける', () => {
    expect(resolvePort(undefined, undefined, '4100')).toEqual({ port: 4100, source: 'config' });
  });

  it('明示された不正値は既定へ落とさずエラーにする (どこの値かを示す)', () => {
    for (const [args, label] of [
      [['abc', undefined, undefined], '--port'],
      [[undefined, '70000', undefined], '環境変数 PORT'],
      [[undefined, undefined, 0], 'config.json'],
      [[undefined, undefined, 3711.5], 'config.json'],
      [[undefined, undefined, '12a'], 'config.json'],
      [[undefined, undefined, { port: 1 }], 'config.json'],
    ] as const) {
      const r = resolvePort(...(args as [string | undefined, string | undefined, unknown]));
      expect('error' in r && r.error).toContain(label);
    }
  });

  it('上位が正しければ下位の不正値は見ない', () => {
    expect(resolvePort('4000', undefined, 'garbage')).toEqual({ port: 4000, source: 'cli' });
  });
});
