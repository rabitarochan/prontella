// 保存ファイルの検証だけをここで守る。作り直しと配置は e2e/workspace.spec.ts が実際の
// サーバーの再起動で確かめる (PtyManager は本物のシェルを起動するので、単体では動かさない)
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecords, parseShellState, shellIntegrationArgs } from './terminalRestore.js';

const conversation = '33333333-3333-4333-8333-333333333333';

describe('parseRecords', () => {
  it('形の合う要素だけを、並びのまま通す', () => {
    const shell = { id: '0a1b2c3d', cwd: 'C:\\repo', claude: false, conversation: null };
    const claude = { id: 'ffffffff', cwd: 'C:\\repo', claude: true, conversation };
    expect(parseRecords([shell, null, 'x', { id: '0a1b2c3d' }, { ...shell, id: '../evil' }, claude])).toEqual([shell, claude]);
  });

  it('会話 ID は UUID でなければ捨てる (シェルのコマンドラインに載るため)', () => {
    const [record] = parseRecords([{ id: '0a1b2c3d', cwd: '/r', claude: true, conversation: `${conversation}; calc` }]);
    expect(record.conversation).toBeNull();
  });

  it.each([null, {}, 'x', 1])('配列でない %j は空', (value) => {
    expect(parseRecords(value)).toEqual([]);
  });
});

describe('parseShellState', () => {
  const cwd = path.resolve('repo', 'sub');

  it('シェルが書いた形をそのまま読む', () => {
    expect(parseShellState(JSON.stringify({ cwd, command: 'pnpm run dev' }))).toEqual({ cwd, command: 'pnpm run dev' });
    expect(parseShellState(JSON.stringify({ cwd, command: null }))).toEqual({ cwd, command: null });
  });

  // プロンプトに打ち込むので、改行があると Enter を押したことになる
  it.each(['a\rb', 'a\nb', 'a\x1b[2Jb', 'a\x03', 'a\x9bb', '   ', 'x'.repeat(4_001), 1])('コマンド %j は捨てる', (command) => {
    expect(parseShellState(JSON.stringify({ cwd, command }))?.command).toBeNull();
  });

  it('相対パスのフォルダーと、壊れた中身は使わない', () => {
    expect(parseShellState(JSON.stringify({ cwd: 'sub', command: 'x' }))).toEqual({ cwd: null, command: 'x' });
    expect(parseShellState('{"cwd":')).toBeNull();
    expect(parseShellState('null')).toBeNull();
  });
});

describe('shellIntegrationArgs', () => {
  it('PowerShell にだけ付ける', () => {
    expect(shellIntegrationArgs('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toEqual(['-NoExit', '-EncodedCommand', expect.any(String)]);
    expect(shellIntegrationArgs('powershell.exe')).toHaveLength(3);
    expect(shellIntegrationArgs('C:\\Windows\\System32\\cmd.exe')).toEqual([]);
    expect(shellIntegrationArgs('C:\\tools\\pwsh-wrapper.cmd')).toEqual([]);
  });
});
