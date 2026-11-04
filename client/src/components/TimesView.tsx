import { useEffect, useMemo, useState } from 'react';
import { Check, Keyboard } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { findWorktree, resolveAndSelect, useAgentEvents } from '../agentEvents';
import { api } from '../api';
import { resolveAgentStatus } from '../agentStatus';
import { formatElapsed, useLang, useT } from '../i18n';
import { exitTimes } from '../layout/mainMode';
import { useSubmitKey, type SubmitKeyMode } from '../layout/submitKeyStore';
import { normPath } from '../sessionLocate';
import { useDeck } from '../store';
import { groupByWorktree, useTimes, type WorktreeTimes } from '../times/timesStore';
import type { AgentPermissionRequest, Report, TerminalSession } from '../types';
import { MarkdownBlock, QuestionCard, ToolInputDetail } from './ChatView';
import StatusBadge from './StatusBadge';

type Decision = 'allow' | 'always' | 'deny';
type AnswerFn = (session: string, requestId: string, decision: Decision, answers?: Record<string, string>, mode?: 'acceptEdits' | 'auto', message?: string) => Promise<void>;

const planOf = (req: AgentPermissionRequest) => {
  const plan = (req.input as { plan?: unknown } | null)?.plan;
  return typeof plan === 'string' ? plan : '';
};

/** プラン承認の 4 択。ダイアログでは「プランを続ける」に追加指示 (note) を添えられる。 */
function PlanActions({ s, req, answer, note }: { s: TerminalSession; req: AgentPermissionRequest; answer: AnswerFn; note?: string }) {
  const t = useT();
  const withNote = Boolean(note?.trim());
  return (
    <div className="chat-perm-actions">
      <button className="chat-perm-allow" onClick={() => void answer(s.id, req.requestId, 'allow')}>
        {t('chat.planApprove')}
      </button>
      <button className="chat-perm-always" onClick={() => void answer(s.id, req.requestId, 'allow', undefined, 'acceptEdits')}>
        {t('chat.planApproveAccept')}
      </button>
      <button className="chat-perm-always" onClick={() => void answer(s.id, req.requestId, 'allow', undefined, 'auto')}>
        {t('chat.planApproveAuto')}
      </button>
      <button className="chat-perm-deny" onClick={() => void answer(s.id, req.requestId, 'deny', undefined, undefined, withNote ? note!.trim() : undefined)}>
        {withNote ? t('times.planContinueWith') : t('chat.planKeep')}
      </button>
    </div>
  );
}

/** プランを画面中央に大きく出す。Markdown 描画 + 追加指示欄 + 同じボタン。 */
function PlanDialog({ s, req, answer, onClose }: { s: TerminalSession; req: AgentPermissionRequest; answer: AnswerFn; onClose: () => void }) {
  const t = useT();
  const [note, setNote] = useState('');
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="times-plan-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogTitle className="chat-perm-title">
          <span className="codicon codicon-shield" />
          {t('chat.planTitle')}
          <span className="times-post-author">
            <span className="codicon codicon-comment-discussion" />
            {s.title}
          </span>
        </DialogTitle>
        <div className="times-plan-body">
          <MarkdownBlock source={planOf(req)} root={s.cwd} />
        </div>
        <textarea className="chat-input" rows={3} placeholder={t('times.planFeedbackPlaceholder')} value={note} onChange={(e) => setNote(e.target.value)} />
        <PlanActions s={s} req={req} answer={answer} note={note} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * 判断待ちカード。chat (SDK) の許可要求 / AskUserQuestion はここで答えられる
 * (チャットの許可カードと同じ部品・同じ文言)。PTY の確認待ちは端末上のダイアログなので
 * ターミナルへ飛ぶボタンだけ。
 */
function DecisionCards({ sdk, pty }: { sdk: TerminalSession[]; pty: TerminalSession[] }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  // 拡大表示中のプラン (requestId)。要求が消えたら (回答済み) 自然に閉じる
  const [planOpen, setPlanOpen] = useState<string | null>(null);
  const cards = sdk.flatMap((s) => (s.requests ?? []).map((req) => ({ s, req })));
  if (cards.length === 0 && pty.length === 0) return null;

  const answer: AnswerFn = async (session, requestId, decision, answers, mode, message) => {
    try {
      await api.answerRequest(session, requestId, decision, answers, mode, message);
      setError(null);
      setPlanOpen(null);
    } catch (err) {
      // 404 = 既に (チャット側で) 処理済み。カードは次の /ws/events で消える
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const openPlan = cards.find((c) => c.req.requestId === planOpen);

  return (
    <div className="times-decision">
      {openPlan && <PlanDialog s={openPlan.s} req={openPlan.req} answer={answer} onClose={() => setPlanOpen(null)} />}
      {cards.map(({ s, req }) => {
        if (req.tool === 'AskUserQuestion') {
          return (
            <div key={req.requestId} className="chat-perm-card chat-q-card">
              <div className="chat-perm-title">
                <span className="codicon codicon-question" />
                {t('chat.questionTitle')}
              </div>
              <QuestionCard
                req={req}
                submitLabel={t('chat.questionSubmit')}
                skipLabel={t('chat.questionSkip')}
                otherPlaceholder={t('chat.questionOtherPlaceholder')}
                onSubmit={(answers) => void answer(s.id, req.requestId, 'allow', answers)}
                onSkip={() => void answer(s.id, req.requestId, 'deny')}
              />
            </div>
          );
        }
        // ExitPlanMode: プランを Markdown で描画し、拡大ダイアログ (追加指示つき) と同じ 4 択
        if (req.tool === 'ExitPlanMode') {
          return (
            <div key={req.requestId} className="chat-perm-card">
              <div className="chat-perm-title">
                <span className="codicon codicon-shield" />
                {t('chat.planTitle')}
                <button className="icon-btn times-plan-expand" title={t('times.planExpand')} onClick={() => setPlanOpen(req.requestId)}>
                  <span className="codicon codicon-screen-full" />
                </button>
              </div>
              <div className="chat-perm-body times-plan-preview">
                <MarkdownBlock source={planOf(req)} root={s.cwd} />
              </div>
              <PlanActions s={s} req={req} answer={answer} />
            </div>
          );
        }
        return (
          <div key={req.requestId} className="chat-perm-card">
            <div className="chat-perm-title">
              <span className="codicon codicon-shield" />
              {req.title ?? t('chat.permissionTitle', { tool: req.tool })}
            </div>
            {req.description && <div className="chat-perm-desc">{req.description}</div>}
            <div className="chat-perm-body">
              <ToolInputDetail tool={req.tool} input={(req.input ?? {}) as Record<string, unknown>} />
            </div>
            <div className="chat-perm-actions">
              <button className="chat-perm-allow" onClick={() => void answer(s.id, req.requestId, 'allow')}>
                {t('chat.allow')}
              </button>
              {req.canAlways && (
                <button className="chat-perm-always" onClick={() => void answer(s.id, req.requestId, 'always')}>
                  {t('chat.alwaysAllow')}
                </button>
              )}
              <button className="chat-perm-deny" onClick={() => void answer(s.id, req.requestId, 'deny')}>
                {t('chat.deny')}
              </button>
            </div>
          </div>
        );
      })}
      {pty.map((s) => (
        <div key={s.id} className="chat-perm-card">
          <div className="chat-perm-title">
            <span className="codicon codicon-terminal" />
            {t('times.ptyWaiting')}
          </div>
          {s.activity?.tool && <div className="chat-perm-desc">{s.activity.tool}</div>}
          <div className="chat-perm-actions">
            <button className="chat-perm-allow" onClick={() => void resolveAndSelect(s.cwd)}>
              {t('times.openTerminal')}
            </button>
          </div>
        </div>
      ))}
      {error && <div className="times-instruct-error">{error}</div>}
    </div>
  );
}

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

  // 投稿が無くても、生きた Claude セッションのある worktree はカラムにする (判断待ちを見せるため)
  const groups = useMemo(
    () =>
      groupByWorktree(
        reports,
        Object.values(sessions)
          .filter((s) => s.claudeDetected)
          .map((s) => ({ cwd: s.cwd, since: s.createdAt })),
      ),
    [reports, sessions],
  );
  // 判断待ち = 最新投稿の decision / chat の許可要求・質問 / PTY の確認待ち
  const waitingOf = (g: WorktreeTimes) => {
    const key = normPath(g.cwd);
    const inCwd = Object.values(sessions).filter((s) => normPath(s.cwd) === key);
    const sdk = inCwd.filter((s) => s.kind === 'sdk' && (s.requests?.length ?? 0) > 0);
    const pty = inCwd.filter((s) => s.kind === 'pty' && s.status === 'waiting');
    const openDecision = Boolean(g.latest?.decision) && !g.latest?.resolvedAt;
    return { sdk, pty, any: openDecision || sdk.length > 0 || pty.length > 0 };
  };
  const pending = groups.filter((g) => waitingOf(g).any).length;

  const labelOf = (cwd: string) => {
    const hit = findWorktree(cwd);
    return hit ? `${hit.repo.name} / ${hit.worktree.branch ?? '(detached)'}` : cwd.split(/[\\/]/).pop() || cwd;
  };

  const renderPost = (r: Report) => (
    <article key={r.id} className={`times-post times-post-${r.state}`}>
      <div className="times-post-head">
        <span className={`times-state times-state-${r.state}`}>{t(`times.state.${r.state}`)}</span>
        {r.title && (
          // 投稿元セッション (指示の投稿では送り先)。セッションが消えても投稿時の名前が残る
          <span className="times-post-author" title={`${r.title} (${r.term})`}>
            <span className={`codicon ${r.kind === 'sdk' ? 'codicon-comment-discussion' : 'codicon-terminal'}`} />
            {r.title}
          </span>
        )}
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
        <div className={`times-field times-field-decision ${r.resolvedAt ? 'times-field-resolved' : ''}`}>
          <span className="times-field-label">
            {t('times.decision')}
            {r.resolvedAt ? (
              <span className="times-resolved-chip">{t('times.resolved')}</span>
            ) : (
              // 口頭やターミナルで答えたとき用。押すと判断待ちバッジが消える (/ws/events で全タブに反映)
              <button className="times-resolve-btn" onClick={() => void api.resolveReport(r.id)}>
                {t('times.resolve')}
              </button>
            )}
          </span>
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
    const waiting = waitingOf(g);
    return (
      <section key={g.cwd} className="times-column">
        <div className="times-column-head">
          <button className="times-column-label" title={`${t('times.openWorktree')} — ${g.cwd}`} onClick={() => void resolveAndSelect(g.cwd)}>
            {labelOf(g.cwd)}
          </button>
          {waiting.any && <span className="times-column-pending">{t('times.pending')}</span>}
          <StatusBadge status={status} compact />
        </div>
        {/* 最新が上に流れるので入力も上: 送った直後の分報が入力欄のすぐ下に出る */}
        <InstructBox cwd={g.cwd} />
        <DecisionCards sdk={waiting.sdk} pty={waiting.pty} />
        {(status === 'busy' || (status === 'waiting' && waiting.sdk.length === 0 && waiting.pty.length === 0)) && (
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
