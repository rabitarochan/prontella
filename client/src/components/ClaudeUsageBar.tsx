// Claude のプラン使用量。左ペイン (Rail) のいちばん下に、リポジトリー一覧のスクロールに
// 関係なく常に出す。
//
// 表示するのは server/usage.ts が SDK の型定義から拾った枠だけ:
// 5 時間枠 / 週枠 / モデル別週枠 (Fable 等) を 1 行ずつ。データはアカウント全体で共通なので
// 取得は usageStore の参照カウント付き共有ポーリング。
//
// 見た目の方針: 文字は常にテーマの前景色 (--fg) で、色を持つのはゲージだけ。通常時の
// ゲージは中立色にしてあるので、注意 (黄) / 警告 (赤) が出たときだけ色が現れる = 目に留まる。
// リセットまでの残り時間は列幅を固定して常に出す (ポーリングごとの再描画で分単位に追従する)。

import { useT } from '../i18n';
import { useUsage, useUsageStore } from '../layout/usageStore';
import type { UsageWindow } from '../types';

/** 使用率がここを超えたら注意 (黄) / 警告 (赤) にする。 */
const WARN_PCT = 80;
const DANGER_PCT = 95;

/** `resetsAt` までの残りを "2h13m" / "5d10h" / "12m" で返す。過ぎていれば null。 */
export function formatRemaining(resetsAt: string | null, now: number): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / (60 * 24));
  const hours = Math.floor((minutes % (60 * 24)) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return `${Math.max(1, minutes)}m`;
}

function level(pct: number): string {
  if (pct >= DANGER_PCT) return ' is-danger';
  if (pct >= WARN_PCT) return ' is-warn';
  return '';
}

function Row({ label, window: w, now }: { label: string; window: UsageWindow; now: number }) {
  const t = useT();
  const pct = Math.round(w.utilization ?? 0);
  const remaining = formatRemaining(w.resetsAt, now);
  return (
    <span className={`usage-row${level(pct)}`}>
      <span className="usage-row-label" title={label}>
        {label}
      </span>
      {/* ゲージは % の視覚的な言い換えなので、読み上げからは外す。
          0% は空のまま、1% 以上は最低 2px 出して「わずかに使っている」と
          「まったく使っていない」を見分けられるようにする */}
      <span className="usage-gauge" aria-hidden="true">
        <span
          className="usage-gauge-fill"
          style={{ width: pct <= 0 ? 0 : `max(2px, ${Math.min(100, pct)}%)` }}
        />
      </span>
      <span className="usage-row-pct">{pct}%</span>
      <span className="usage-row-reset" title={remaining ? t('usage.resetsIn', { remaining }) : undefined}>
        {remaining ?? ''}
      </span>
    </span>
  );
}

export default function ClaudeUsageBar() {
  const t = useT();
  const { usage, loading } = useUsage();
  const refresh = useUsageStore((s) => s.refresh);
  const now = Date.now();

  if (loading && usage === null) {
    return <div className="rail-usage is-loading">{t('usage.loading')}</div>;
  }
  // 取得不可 (API キー運用 / Bedrock / Vertex / SDK 未対応) は何も出さない
  if (!usage || !usage.available) return null;

  const rows = [
    { key: 'five', label: t('usage.fiveHour'), window: usage.fiveHour },
    { key: 'week', label: t('usage.weekly'), window: usage.sevenDay },
    ...usage.modelScoped.map((m) => ({ key: `model:${m.displayName}`, label: m.displayName, window: m as UsageWindow })),
  ].filter((r): r is { key: string; label: string; window: UsageWindow } => !!r.window && r.window.utilization !== null);

  if (rows.length === 0) return null;

  const tooltip = [
    t('usage.tooltipUpdated', { time: new Date(usage.fetchedAt).toLocaleTimeString() }),
    t('usage.refreshHint'),
  ].join('\n');

  return (
    <button className="rail-usage" title={tooltip} onClick={() => void refresh()} aria-label={t('usage.refresh')}>
      {rows.map((r) => (
        <Row key={r.key} label={r.label} window={r.window} now={now} />
      ))}
    </button>
  );
}
