import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useT, type StringKey } from '../i18n';
import type { AgentStatus } from '../types';

// 色はステータストークン (--status-*)。作業中 (busy) と確認待ち (waiting) = 黄 / 終わって待機中 (idle) = 緑。
// 同じ対応をデッキのカード・ベル・タイムラインも使う (styles.css の .card-* / .bell-dot-* / .timeline-*)。
// 黄色の 2 つは印の形と動きで見分ける: 作業中は欠けた輪が回り、確認待ちは塗りの点が点滅する
// (点滅は Tailwind の animate-pulse に duration 上書き)。
const LABELS: Record<AgentStatus, { key: StringKey; className: string; dotClassName?: string }> = {
  busy: {
    key: 'status.busy',
    className: 'border-[var(--status-yellow)] text-[var(--status-yellow)]',
    // 輪は 7px だと潰れるので 9px にし、負のマージンで外寸を点 (7px) と同じに保つ (状態が変わっても行が動かない)
    dotClassName:
      '-m-px size-[9px] border-2 border-current border-r-transparent bg-transparent animate-spin [animation-duration:0.9s]',
  },
  waiting: {
    key: 'status.waiting',
    className: 'border-[var(--status-yellow)] text-[var(--status-yellow)]',
    dotClassName: 'animate-pulse [animation-duration:0.6s]',
  },
  // idle の枠線色は明示する (既定 border-color が --border になったため。
  // busy/waiting と同じく「枠もステータス色」の従来の見た目を維持)
  idle: { key: 'status.idle', className: 'border-[var(--status-green)] text-[var(--status-green)]' },
  shell: { key: 'status.shell', className: 'text-muted-foreground' },
  none: { key: 'status.none', className: 'text-muted-foreground opacity-60' },
};

export default function StatusBadge({
  status,
  compact,
  dot,
}: {
  status: AgentStatus;
  compact?: boolean;
  /** 枠なしの 7px ドットのみ (レールの worktree 行用。モックアップの mini-dot)。 */
  dot?: boolean;
}) {
  const t = useT();
  const { key, className, dotClassName } = LABELS[status] ?? LABELS.none;
  const text = t(key);
  if (dot) {
    return (
      <span
        className={cn('inline-block size-[7px] shrink-0 rounded-full bg-current', className, dotClassName)}
        title={t('status.agentTooltip', { status: text })}
      />
    );
  }
  return (
    <Badge
      variant="outline"
      className={cn('gap-1.5', className)}
      title={t('status.agentTooltip', { status: text })}
    >
      <span className={cn('size-[7px] rounded-full bg-current', dotClassName)} />
      {!compact && text}
    </Badge>
  );
}
