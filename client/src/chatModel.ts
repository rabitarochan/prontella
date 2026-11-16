// エージェントのステータスバーに出すモデル名の決め方 (ChatView)。
// 純関数に出してあるのは、分岐を実ペイロードで固定するため (chatModel.test.ts)。

import type { AgentModelInfo } from './types';

/**
 * いま選ばれているモデル一覧の行。
 *
 * `model` は解決済みの id ('claude-fable-5-2') で届くので、それだけでは 'default' の行と
 * 同じ id を指す名前つきの行 ('fable') を区別できない。サーバーが選択を知っていれば
 * (`modelChoice`) それが正。知らなければ id から引くが、名前つきの行を 'default' より優先する
 * — 「どのモデルで動いているか」を見せるのが目的なので。
 */
export function currentModelRow(
  models: AgentModelInfo[],
  meta: { model: string | null; modelChoice?: string | null },
): AgentModelInfo | null {
  const { model, modelChoice } = meta;
  if (modelChoice) {
    const chosen = models.find((m) => m.value === modelChoice);
    if (chosen) return chosen;
  }
  if (!model) return null;
  return (
    models.find((m) => m.value === model) ??
    models.find((m) => m.value !== 'default' && m.resolvedModel === model) ??
    models.find((m) => m.resolvedModel === model) ??
    null
  );
}

/**
 * 行の表示名。'default' の行は括弧の中を実際のモデル名に差し替える
 * (「Default (recommended)」→「Default (Fable 5.2)」)。
 *
 * 実際のモデル名は、同じ id を指す名前つきの行の displayName。無ければ id から 'claude-' を
 * 外したもの。description は使わない (他の行では散文で、モデル名が入る契約が無い)。
 */
export function modelDisplayName(models: AgentModelInfo[], row: AgentModelInfo): string {
  if (row.value !== 'default' || !row.resolvedModel) return row.displayName;
  const actual =
    models.find((m) => m.value !== 'default' && m.resolvedModel === row.resolvedModel)?.displayName ??
    row.resolvedModel.replace(/^claude-/, '');
  return `${row.displayName.replace(/\s*\([^)]*\)\s*$/, '')} (${actual})`;
}
