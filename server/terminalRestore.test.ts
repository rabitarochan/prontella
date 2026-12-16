// 保存ファイルの検証だけをここで守る。作り直しと配置は e2e/workspace.spec.ts が実際の
// サーバーの再起動で確かめる (PtyManager は本物のシェルを起動するので、単体では動かさない)
import { describe, expect, it } from 'vitest';
import { parseRecords } from './terminalRestore.js';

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
