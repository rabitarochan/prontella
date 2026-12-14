import { describe, expect, it } from 'vitest';
import { parseAllowedHosts, rejectReason } from './originGuard.js';

const TS = 'mypc.tail1234.ts.net';

describe('rejectReason', () => {
  it.each([
    ['デスクトップ版', '127.0.0.1:3711', 'http://127.0.0.1:3711', []],
    ['npm run dev', 'localhost:3711', 'http://localhost:3711', []],
    ['Host の大文字', 'LOCALHOST:3711', 'http://localhost:3711', []],
    ['Claude Code のフック / CLI (Origin なし)', '127.0.0.1:3711', undefined, []],
    ['Host も Origin も無い', undefined, undefined, []],
    ['LAN の IP で開いたスマホ', '192.168.1.5:3711', 'http://192.168.1.5:3711', []],
    ['IPv6', '[::1]:3711', 'http://[::1]:3711', []],
    ['許可した名前', TS, `https://${TS}`, [TS]],
    ['Host を書き換えるプロキシ越しの許可した名前', '127.0.0.1:3711', `https://${TS}`, [TS]],
  ] as const)('通す: %s', (_label, host, origin, allowed) => {
    expect(rejectReason(host, origin, allowed)).toBeNull();
  });

  it.each([
    ['別サイトの WebSocket', '127.0.0.1:3711', 'https://evil.example', []],
    ['同じ PC の別ポート', '127.0.0.1:3711', 'http://127.0.0.1:5173', []],
    ['localhost と 127.0.0.1 は別オリジン', '127.0.0.1:3711', 'http://localhost:3711', []],
    ['サンドボックス iframe / file:', '127.0.0.1:3711', 'null', []],
    ['file: の Origin', '127.0.0.1:3711', 'file://', []],
    ['拡張機能', '127.0.0.1:3711', 'chrome-extension://abcdef', []],
    ['DNS リバインディング (Origin なし)', 'evil.example:3711', undefined, []],
    ['DNS リバインディング (同一オリジン)', 'evil.example:3711', 'http://evil.example:3711', []],
    ['IP に見える名前', '127.0.0.1.nip.io:3711', undefined, []],
    ['userinfo 付きの Host', 'evil.example@127.0.0.1:3711', undefined, []],
    ['正規化で変わる IP 表記', '0x7f.1:3711', undefined, []],
    ['空の Host', '', undefined, []],
    ['未許可の名前', TS, `https://${TS}`, []],
    ['Host が無く Origin だけ', undefined, 'http://127.0.0.1:3711', []],
  ] as const)('弾く: %s', (_label, host, origin, allowed) => {
    expect(rejectReason(host, origin, allowed)).not.toBeNull();
  });
});

describe('parseAllowedHosts', () => {
  it('文字列だけを小文字で残し、空文字は捨てる', () => {
    expect(parseAllowedHosts(['MyPC.ts.net', '', 3, null])).toEqual(['mypc.ts.net']);
    expect(parseAllowedHosts('mypc')).toEqual([]);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});
