import { describe, expect, it } from 'vitest';
import { partitionSessions, recordSessionKinds, sessionKind } from './sessionKinds';

// レジストリーはモジュールスコープなので、テストごとに別の id を使う。
const live = (entries: [string, 'pty' | 'sdk'][]) => new Map(entries.map(([id, kind]) => [id, { kind }]));

describe('partitionSessions', () => {
  it('生きているセッションは一覧の種類で分ける (レジストリーが食い違っていても一覧が正)', () => {
    recordSessionKinds([{ id: 'a-live-sdk', kind: 'pty' }]); // わざと逆を記録
    const out = partitionSessions(
      ['a-live-pty', 'a-live-sdk'],
      live([
        ['a-live-pty', 'pty'],
        ['a-live-sdk', 'sdk'],
      ]),
      true,
    );
    expect(out).toEqual({ pty: ['a-live-pty'], sdk: ['a-live-sdk'] });
  });

  it('このページで生きているのを見た終了済みセッションは、レジストリーの種類で残る', () => {
    recordSessionKinds([
      { id: 'b-dead-pty', kind: 'pty' },
      { id: 'b-dead-sdk', kind: 'sdk' },
    ]);
    for (const ready of [true, false]) {
      expect(partitionSessions(['b-dead-pty', 'b-dead-sdk'], live([]), ready)).toEqual({
        pty: ['b-dead-pty'],
        sdk: ['b-dead-sdk'],
      });
    }
  });

  it('一覧が届く前の種類不明は pty に寄せる (復元済みのターミナルを先に描くため)', () => {
    expect(partitionSessions(['c-unknown-1', 'c-unknown-2'], live([]), false)).toEqual({
      pty: ['c-unknown-1', 'c-unknown-2'],
      sdk: [],
    });
  });

  it('一覧が届いた後の種類不明は、どちらのパネルにも入れない', () => {
    // ページを閉じている間に終了した SDK セッション: 一覧にもレジストリーにも居ない。
    // pty に落とすとターミナル側が取り込んでアクティブなタブが動く (F1)
    const out = partitionSessions(
      ['d-t1', 'd-gone', 'd-t2'],
      live([
        ['d-t1', 'pty'],
        ['d-t2', 'pty'],
      ]),
      true,
    );
    expect(out).toEqual({ pty: ['d-t1', 'd-t2'], sdk: [] });
  });

  it('順序は ids の並びを保つ', () => {
    const out = partitionSessions(
      ['e-3', 'e-1', 'e-2', 'e-4'],
      live([
        ['e-1', 'pty'],
        ['e-2', 'sdk'],
        ['e-3', 'pty'],
        ['e-4', 'sdk'],
      ]),
      true,
    );
    expect(out).toEqual({ pty: ['e-3', 'e-1'], sdk: ['e-2', 'e-4'] });
  });
});

describe('sessionKind', () => {
  it('未知の id は pty 扱い (kind 導入前のレイアウトとの互換。集計表示用)', () => {
    expect(sessionKind('f-never-seen')).toBe('pty');
  });
});
