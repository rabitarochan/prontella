import { useEffect, useMemo, useState } from 'react';
import { Check, Keyboard } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { findWorktree, resolveAndSelect, useAgentEvents } from '../agentEvents';
import { api } from '../api';
import { resolveAgentStatus } from '../agentStatus';
import { formatElapsed, useLang, useT } from '../i18n';
import { exitTimes } from '../layout/mainMode';
import { useSubmitKey, type SubmitKeyMode } from '../layout/submitKeyStore';
import { useDeck } from '../store';
import { groupByWorktree, useTimes, type WorktreeTimes } from '../times/timesStore';
import type { Report } from '../types';
import StatusBadge from './StatusBadge';

/**
 * 分報ビュー: TweetDeck 風に worktree ごとのカラムを横に並べ、各カラムにそのエージェントの
 * 分報 (post_report) を X のタイムラインのように新しい順で流す。
 * 完了サマリー (state=done) は途中の投稿より目立たせ、最新の投稿に decision があるカラムには
 * 判断待ちバッジを出す。カラムのラベルを押すとその worktree へ飛ぶ (回答はターミナルで行う)。
 */
/** カラム先頭の指示入力。送り先の選択 (idle セッション or 新規 chat) はサーバーが決める。
 *  送信キーは Agent パネルと同じ設定 (useSubmitKey) を共有する。 */
function InstructBox({ cwd }: { cwd: string }) {
  const t = useT();
  const submitKey = useSubmitKey((s) => s.mode);
  const setSubmitKey = useSubmitKey((s) => s.setMode);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError(null);
    try {
      await api.instruct(cwd, body);
      setText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="times-instruct">
      <textarea
        className="chat-input"
        rows={3}
        placeholder={t(submitKey === 'enter' ? 'times.instruct.placeholder' : 'times.instruct.placeholderCtrl')}
        value={text}
        disabled={sending}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          // ChatView と同じ: 'enter' = Enter 送信 (Shift+Enter 改行) / 'ctrlEnter' = Ctrl+Enter 送信
          if (submitKey === 'enter' ? !e.shiftKey : e.ctrlKey) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="times-instruct-actions">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="chat-inputkey" title={t('chat.submitKeyTooltip')}>
              <Keyboard />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
            {(['enter', 'ctrlEnter'] as SubmitKeyMode[]).map((mode) => (
              <DropdownMenuItem key={mode} onSelect={() => setSubmitKey(mode)}>
                {t(mode === 'enter' ? 'chat.submitKeyEnter' : 'chat.submitKeyCtrlEnter')}
                {submitKey === mode && <Check className="ml-auto text-primary" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <button className="icon-btn" title={t('times.instruct.send')} disabled={sending || !text.trim()} onClick={() => void send()}>
          <span className="codicon codicon-send" />
        </button>
      </div>
      {error && <div className="times-instruct-error">{error}</div>}
    </div>
  );
}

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

  const renderPost = (r: Report) => (
    <article key={r.id} className={`times-post times-post-${r.state}`}>
      <div className="times-post-head">
        <span className={`times-state times-state-${r.state}`}>{t(`times.state.${r.state}`)}</span>
        <span className="times-time" title={new Date(r.ts).toLocaleString()}>
          {t('times.ago', { t: formatElapsed(lang, r.ts, now) })}
        </span>
      </div>
      <div className="times-field-text">{r.done}</div>
      {r.next && (
        <div className="times-field">
          <span className="times-field-label">{t('times.next')}</span>
          <div className="times-field-text">{r.next}</div>
        </div>
      )}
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
    </article>
  );

  const renderColumn = (g: WorktreeTimes) => {
    // 生きているセッションの状態。sessions は cwd しか持たないので agent.status は 'none' 固定でよい
    const status = resolveAgentStatus(sessions, sessionsLoaded, { path: g.cwd, agent: { status: 'none' } });
    return (
      <section key={g.cwd} className="times-column">
        <div className="times-column-head">
          <button className="times-column-label" title={`${t('times.openWorktree')} — ${g.cwd}`} onClick={() => void resolveAndSelect(g.cwd)}>
            {labelOf(g.cwd)}
          </button>
          {g.latest.decision && <span className="times-column-pending">{t('times.pending')}</span>}
          <StatusBadge status={status} compact />
        </div>
        {/* 最新が上に流れるので入力も上: 送った直後の分報が入力欄のすぐ下に出る */}
        <InstructBox cwd={g.cwd} />
        {(status === 'busy' || status === 'waiting') && (
          <div className={`times-running times-running-${status}`}>
            <span className={`codicon ${status === 'busy' ? 'codicon-loading codicon-modifier-spin' : 'codicon-bell'}`} />
            {t(status === 'busy' ? 'times.running' : 'status.waiting')}
          </div>
        )}
        <div className="times-timeline">{g.history.map(renderPost)}</div>
      </section>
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
        <div className="times-deck" data-repos={repos.length}>
          {groups.map(renderColumn)}
        </div>
      )}
    </div>
  );
}
