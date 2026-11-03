import { useEffect, useMemo, useState } from 'react';
import { findWorktree, resolveAndSelect, useAgentEvents } from '../agentEvents';
import { resolveAgentStatus } from '../agentStatus';
import { formatElapsed, useLang, useT } from '../i18n';
import { exitTimes } from '../layout/mainMode';
import { useDeck } from '../store';
import { groupByWorktree, useTimes, type WorktreeTimes } from '../times/timesStore';
import type { Report } from '../types';
import StatusBadge from './StatusBadge';

/**
 * 分報ビュー: 全 worktree のエージェントの作業報告 (post_report) をカードで並べる main ビュー。
 * 判断待ち (最新の分報に decision がある) のカードを先頭に出し、黄色で強調する。
 * カードのラベルを押すとその worktree へ飛ぶ (回答はターミナルで行う)。
 */
export default function TimesView() {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const reports = useTimes((s) => s.reports);
  const loaded = useTimes((s) => s.loaded);
  const load = useTimes((s) => s.load);
  const sessions = useAgentEvents((s) => s.sessions);
  const sessionsLoaded = useAgentEvents((s) => s.loaded);
  // ラベルは cwd → 登録済み worktree の解決結果なので、repos の読み込みでも再計算する
  const repos = useDeck((s) => s.repos);
  const [now, setNow] = useState(() => Date.now());
  const [openHistory, setOpenHistory] = useState<string | null>(null);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);

  const groups = useMemo(() => groupByWorktree(reports), [reports]);
  const pending = groups.filter((g) => g.latest.decision).length;

  const labelOf = (cwd: string) => {
    const hit = findWorktree(cwd);
    return hit ? `${hit.repo.name} / ${hit.worktree.branch ?? '(detached)'}` : cwd.split(/[\\/]/).pop() || cwd;
  };

  const renderReport = (r: Report, compact: boolean) => (
    <div key={r.id} className={`times-report${compact ? ' times-report-compact' : ''}`}>
      <div className="times-report-head">
        <span className={`times-state times-state-${r.state}`}>{t(`times.state.${r.state}`)}</span>
        <span className="times-time" title={new Date(r.ts).toLocaleString()}>
          {t('times.ago', { t: formatElapsed(lang, r.ts, now) })}
        </span>
      </div>
      {r.decision && (
        <div className="times-field times-field-decision">
          <span className="times-field-label">{t('times.decision')}</span>
          <div className="times-field-text">{r.decision}</div>
        </div>
      )}
      {r.blocker && (
        <div className="times-field times-field-blocker">
          <span className="times-field-label">{t('times.blocker')}</span>
          <div className="times-field-text">{r.blocker}</div>
        </div>
      )}
      <div className="times-field">
        <span className="times-field-label">{t('times.done')}</span>
        <div className="times-field-text">{r.done}</div>
      </div>
      {r.next && (
        <div className="times-field">
          <span className="times-field-label">{t('times.next')}</span>
          <div className="times-field-text">{r.next}</div>
        </div>
      )}
    </div>
  );

  const renderCard = (g: WorktreeTimes) => {
    // 生きているセッションの状態。sessions は cwd しか持たないので agent.status は 'none' 固定でよい
    const status = resolveAgentStatus(sessions, sessionsLoaded, { path: g.cwd, agent: { status: 'none' } });
    const historyOpen = openHistory === g.cwd;
    return (
      <div key={g.cwd} className={`times-card${g.latest.decision ? ' times-card-decision' : ''}`}>
        <div className="times-card-head">
          <button className="times-card-label" title={`${t('times.openWorktree')} — ${g.cwd}`} onClick={() => void resolveAndSelect(g.cwd)}>
            {labelOf(g.cwd)}
          </button>
          <StatusBadge status={status} compact />
        </div>
        {renderReport(g.latest, false)}
        {g.history.length > 1 && (
          <button className="times-history-toggle" onClick={() => setOpenHistory(historyOpen ? null : g.cwd)}>
            <span className={`codicon codicon-chevron-${historyOpen ? 'down' : 'right'}`} />
            {t('times.history', { n: g.history.length - 1 })}
          </button>
        )}
        {historyOpen && <div className="times-history">{g.history.slice(1).map((r) => renderReport(r, true))}</div>}
      </div>
    );
  };

  return (
    <div className="monitor-view">
      <div className="monitor-header">
        <span className="codicon codicon-comment-discussion" />
        <span className="monitor-header-title">{t('times.title')}</span>
        <span className="monitor-header-count">{t('times.count', { n: groups.length, d: pending })}</span>
        <span className="monitor-header-spacer" />
        <span className="vnc-view-actions">
          <button className="icon-btn" title={t('times.close')} onClick={exitTimes}>
            <span className="codicon codicon-close" />
          </button>
        </span>
      </div>
      {groups.length === 0 ? (
        <div className="placeholder">
          <h2>{t('times.title')}</h2>
          <p>{loaded ? t('times.empty') : t('common.loading')}</p>
          <p>{t('times.emptyHint')}</p>
        </div>
      ) : (
        // repos は labelOf が読む。依存に入れるため参照だけしておく
        <div className="times-grid" data-repos={repos.length}>
          {groups.map(renderCard)}
        </div>
      )}
    </div>
  );
}
