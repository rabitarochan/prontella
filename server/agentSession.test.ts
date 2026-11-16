import { describe, expect, it } from 'vitest';
import { readAppliedSettings, recordPreview, staleRecordIds } from './agentSession.js';

describe('recordPreview', () => {
  it('最初の指示を 1 行にして返す', () => {
    expect(
      recordPreview([
        { kind: 'command_output', text: 'Remote Control: ...', ts: 1 },
        { kind: 'user', text: '  ログインの\n  バグを直して\t', ts: 2 },
        { kind: 'assistant', text: 'はい', ts: 3 },
        { kind: 'user', text: '次の指示', ts: 4 },
      ]),
    ).toBe('ログインの バグを直して');
  });

  it('80 文字を超えたら、省略記号込みで 80 文字に切る', () => {
    const preview = recordPreview([{ kind: 'user', text: 'あ'.repeat(200), ts: 1 }]);
    expect(preview).toHaveLength(80);
    expect(preview.endsWith('…')).toBe(true);
    expect(recordPreview([{ kind: 'user', text: 'a'.repeat(80), ts: 1 }])).toBe('a'.repeat(80));
  });

  it('空の指示 (画像だけ) は飛ばして次の指示を使う', () => {
    expect(
      recordPreview([
        { kind: 'user', text: '   ', images: 1, ts: 1 },
        { kind: 'user', text: 'これを見て', ts: 2 },
      ]),
    ).toBe('これを見て');
  });

  it('指示が無い・壊れた要素が混ざっていても空文字で返る', () => {
    expect(recordPreview([])).toBe('');
    expect(recordPreview([{ kind: 'assistant', text: 'x', ts: 1 }])).toBe('');
    expect(recordPreview([null, 'x', { kind: 'user' }, { kind: 'user', text: 3 }])).toBe('');
  });
});

describe('staleRecordIds', () => {
  const records = [
    { deckId: 'old', savedAt: 100 },
    { deckId: 'newest', savedAt: 400 },
    { deckId: 'mid', savedAt: 200 },
    { deckId: 'new', savedAt: 300 },
  ];

  it('新しい順に keep 件を残し、残りを古い順に関係なく全部返す', () => {
    expect(staleRecordIds(records, 2).sort()).toEqual(['mid', 'old']);
    expect(staleRecordIds(records, 3)).toEqual(['old']);
  });

  it('keep 件以下なら何も消さない', () => {
    expect(staleRecordIds(records, 4)).toEqual([]);
    expect(staleRecordIds(records, 30)).toEqual([]);
    expect(staleRecordIds([], 30)).toEqual([]);
  });

  it('31 件あれば、いちばん古い 1 件だけ消す', () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ deckId: `r${i}`, savedAt: 1000 + i }));
    expect(staleRecordIds(many, 30)).toEqual(['r0']);
  });

  it('引数の配列は並べ替えない', () => {
    const copy = records.map((r) => r.deckId);
    staleRecordIds(records, 1);
    expect(records.map((r) => r.deckId)).toEqual(copy);
  });
});

describe('readAppliedSettings', () => {
  it('実測した応答の形から model / effort / 設定ファイルの model を読む', () => {
    // 2026-11-16 実測 (SDK 0.3.322)。applied と effective の読む鍵だけ残した
    const res = {
      effective: { model: 'fable', modelSettings: { 'claude-fable-5-2': { effortLevel: 'xhigh' } } },
      sources: [],
      applied: { model: 'claude-fable-5-2', effort: 'xhigh', advisor: null, ultracode: false },
    };
    expect(readAppliedSettings(res)).toEqual({ model: 'claude-fable-5-2', effort: 'xhigh', settingsModel: 'fable' });
  });

  it('effort を送らないモデル (null) と、設定に model が無い場合', () => {
    expect(readAppliedSettings({ effective: {}, applied: { model: 'claude-haiku-4-5-20251001', effort: null } })).toEqual({
      model: 'claude-haiku-4-5-20251001',
      effort: null,
      settingsModel: null,
    });
    expect(readAppliedSettings({ applied: { model: 'claude-opus-5-5', effort: 'high' } })).toEqual({
      model: 'claude-opus-5-5',
      effort: 'high',
      settingsModel: null,
    });
  });

  it('文字列でない値は null に落とす', () => {
    expect(readAppliedSettings({ effective: { model: 3 }, applied: { model: {}, effort: 5 } })).toEqual({
      model: null,
      effort: null,
      settingsModel: null,
    });
  });

  it('形が違えば null (呼び出し側は何もしない)', () => {
    expect(readAppliedSettings(undefined)).toBeNull();
    expect(readAppliedSettings(null)).toBeNull();
    expect(readAppliedSettings('x')).toBeNull();
    expect(readAppliedSettings({})).toBeNull();
    expect(readAppliedSettings({ effective: { model: 'fable' } })).toBeNull();
    expect(readAppliedSettings({ applied: null })).toBeNull();
  });
});
