import { describe, expect, it } from 'vitest';
import { compactTokensLabel, currentModelRow, fmtTokens, modelDisplayName } from './chatModel';
import type { AgentModelInfo } from './types';

// supportedModels() の実ペイロード (2026-11-16 実測、SDK 0.3.322 / claude 2.1.322)。
// 14 行のうち先頭 5 行 + 明示 id の 2 行。UI が読まない鍵 (supportsFastMode 等) は省いた。
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS: AgentModelInfo[] = [
  { value: 'default', resolvedModel: 'claude-fable-5-2', displayName: 'Default (recommended)', description: 'Fable 5.2', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable for your hardest and longest-running tasks', supportsEffort: true, supportedEffortLevels: EFFORT },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
];

const row = (model: string | null, modelChoice?: string | null, models = MODELS) =>
  currentModelRow(models, { model, modelChoice })?.value ?? null;

describe('currentModelRow', () => {
  it('選択 (modelChoice) が分かっていれば、解決済み id が同じ行があってもそれを採る', () => {
    // 'default' と 'fable' はどちらも claude-fable-5-2 を指す
    expect(row('claude-fable-5-2', 'default')).toBe('default');
    expect(row('claude-fable-5-2', 'fable')).toBe('fable');
    expect(row('claude-opus-5-5', 'opus')).toBe('opus');
  });

  it('model がまだ届いていなくても、選択だけで行を決められる', () => {
    expect(row(null, 'default')).toBe('default');
    expect(row(null, 'sonnet')).toBe('sonnet');
  });

  it('選択が分からないとき、model が行の value ならその行', () => {
    // setModel 直後は model に alias がそのまま入る (get_settings が使えない SDK での経路)
    expect(row('fable')).toBe('fable');
    expect(row('default')).toBe('default');
    expect(row('claude-fable-5-1', null)).toBe('claude-fable-5-1');
  });

  it("選択が分からないとき、解決済み id は名前つきの行を 'default' より優先する", () => {
    expect(row('claude-fable-5-2')).toBe('fable');
    expect(row('claude-fable-5-2', null)).toBe('fable');
    expect(row('claude-opus-5-5')).toBe('opus');
    expect(row('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
  });

  it("名前つきの行が無い id は 'default' の行に落ちる", () => {
    const models = MODELS.filter((m) => m.value !== 'fable');
    expect(row('claude-fable-5-2', null, models)).toBe('default');
  });

  it('一覧に無い選択 (設定ファイルの独自表記など) は無視して id から引く', () => {
    expect(row('claude-sonnet-5-5', 'sonnet[1m]')).toBe('sonnet');
    expect(row('claude-fable-5-2', 'opusplan')).toBe('fable');
  });

  it('どこにも当たらなければ null', () => {
    expect(row(null)).toBeNull();
    expect(row(null, null)).toBeNull();
    expect(row('claude-unknown-9')).toBeNull();
    expect(row('claude-unknown-9', 'nope')).toBeNull();
    expect(row('claude-fable-5-2', 'default', [])).toBeNull();
  });
});

describe('modelDisplayName', () => {
  const byValue = (value: string, models = MODELS) => models.find((m) => m.value === value)!;

  it("'default' の行は括弧の中を実際のモデル名に差し替える", () => {
    expect(modelDisplayName(MODELS, byValue('default'))).toBe('Default (Fable 5.2)');
  });

  it('既定が別のモデルを指していれば、その名前になる', () => {
    const models = MODELS.map((m) => (m.value === 'default' ? { ...m, resolvedModel: 'claude-opus-5-5' } : m));
    expect(modelDisplayName(models, byValue('default', models))).toBe('Default (Opus 5.5)');
  });

  it("'default' 以外の行はそのまま", () => {
    expect(modelDisplayName(MODELS, byValue('fable'))).toBe('Fable 5.2');
    expect(modelDisplayName(MODELS, byValue('opus'))).toBe('Opus 5.5');
    expect(modelDisplayName(MODELS, byValue('claude-haiku-4-5-20251001'))).toBe('Haiku 4.5');
  });

  it("名前つきの行が無ければ id から 'claude-' を外して使う (description は使わない)", () => {
    const models = MODELS.filter((m) => m.value !== 'fable');
    expect(modelDisplayName(models, byValue('default', models))).toBe('Default (fable-5-2)');
  });

  it('resolvedModel が無い (古い CLI) なら元の表示名のまま', () => {
    const bare: AgentModelInfo = { value: 'default', displayName: 'Default (recommended)', description: '' };
    expect(modelDisplayName([bare], bare)).toBe('Default (recommended)');
  });

  it('括弧の無い表示名には括弧を足す', () => {
    const models = MODELS.map((m) => (m.value === 'default' ? { ...m, displayName: 'Default' } : m));
    expect(modelDisplayName(models, byValue('default', models))).toBe('Default (Fable 5.2)');
  });
});

describe('fmtTokens', () => {
  it('1000 未満はそのまま、以上は k / M に丸める', () => {
    expect(fmtTokens(0)).toBe('0');
    expect(fmtTokens(999)).toBe('999');
    expect(fmtTokens(1000)).toBe('1.0k');
    expect(fmtTokens(33278)).toBe('33.3k');
    expect(fmtTokens(1_234_567)).toBe('1.2M');
  });
});

describe('compactTokensLabel', () => {
  it('圧縮の前後がそろっていれば「前 → 後」', () => {
    // 実測の値 (2026-11-16): pre_tokens 33278 / post_tokens 13727
    expect(compactTokensLabel(33278, 13727)).toBe('33.3k → 13.7k');
  });

  it('片方でも欠けていれば出さない', () => {
    expect(compactTokensLabel(33278, null)).toBeNull();
    expect(compactTokensLabel(null, 13727)).toBeNull();
    expect(compactTokensLabel(null, null)).toBeNull();
  });
});