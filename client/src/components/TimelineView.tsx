import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Keyboard } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { findWorktree, resolveAndSelect, useAgentEvents } from '../agentEvents';
import { api } from '../api';
import { resolveAgentStatus } from '../agentStatus';
import { formatElapsed, useLang, useT } from '../i18n';
import { exitTimeline } from '../layout/mainMode';
import { useSubmitKey, type SubmitKeyMode } from '../layout/submitKeyStore';
import { normPath } from '../sessionLocate';
import { useDeck } from '../store';
import { useTimelineView } from '../layout/timelineViewStore';
import { groupByWorktree, splitThreads, useTimeline, type Thread } from '../timeline/timelineStore';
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
        {withNote ? t('timeline.planContinueWith') : t('chat.planKeep')}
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
      <DialogContent className="timeline-plan-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogTitle className="chat-perm-title">
          <span className="codicon codicon-shield" />
          {t('chat.planTitle')}
          <span className="timeline-post-author">
            <span className={`codicon ${s.kind === 'sdk' ? 'codicon-comment-discussion' : 'codicon-terminal'}`} />
            {s.title}
          </span>
        </DialogTitle>
        <div className="timeline-plan-body">
          <MarkdownBlock source={planOf(req)} root={s.cwd} />
        </div>
        <textarea className="chat-input" rows={3} placeholder={t('timeline.planFeedbackPlaceholder')} value={note} onChange={(e) => setNote(e.target.value)} />
        <PlanActions s={s} req={req} answer={answer} note={note} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * 判断待ちカード。chat (SDK) の許可要求と、chat / CLI の AskUserQuestion・プラン承認は
 * ここで答えられる (チャットの許可カードと同じ部品・同じ文言)。CLI のそれ以外の確認待ちは
 * 端末上のダイアログなので、ターミナルへ飛ぶボタンだけ。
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
    <div className="timeline-decision">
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
                <button className="icon-btn timeline-plan-expand" title={t('timeline.planExpand')} onClick={() => setPlanOpen(req.requestId)}>
                  <span className="codicon codicon-screen-full" />
                </button>
              </div>
              <div className="chat-perm-body timeline-plan-preview">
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
            {t('timeline.ptyWaiting')}
          </div>
          {s.activity?.tool && <div className="chat-perm-desc">{s.activity.tool}</div>}
          <div className="chat-perm-actions">
            <button className="chat-perm-allow" onClick={() => void resolveAndSelect(s.cwd, s.id)}>
              {t('timeline.openTerminal')}
            </button>
          </div>
        </div>
      ))}
      {error && <div className="timeline-instruct-error">{error}</div>}
    </div>
  );
}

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
    <div className="timeline-instruct">
      <textarea
        className="chat-input"
        rows={3}
        placeholder={t(submitKey === 'enter' ? 'timeline.instruct.placeholder' : 'timeline.instruct.placeholderCtrl')}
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
      <div className="timeline-instruct-actions">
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
        <button className="icon-btn" title={t('timeline.instruct.send')} disabled={sending || !text.trim()} onClick={() => void send()}>
          <span className="codicon codicon-send" />
        </button>
      </div>
      {error && <div className="timeline-instruct-error">{error}</div>}
    </div>
  );
}

/** これより長い本文は畳んで出す (完了報告は 90 パーセンタイルで 1,300 文字を超える) */
const LONG_TEXT = 600;

/**
 * 人の指示。打ったままの文字列で、縦に長ければ畳む。
 * エージェントの本文と違って文字数では決めない — 貼り付けたログや箇条書きは短い行が何十行も
 * 続くので、文字数は少ないのに縦に長い。畳んだ高さからはみ出しているかを実寸で測る。
 */
function InstructionBody({ text }: { text: string }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    // 開いているあいだは畳んだ高さが無いので測れない。開けたのは長かったからなので long は据え置く
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    // 幅や文字の大きさが後から変わったら測り直す
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, text]);

  return (
    <>
      <div ref={ref} className={`timeline-field-text ${open ? '' : long ? 'timeline-clamp' : 'timeline-clamp-probe'}`}>
        {text}
      </div>
      {long && (
        <button className="timeline-more" onClick={() => setOpen(!open)}>
          {t(open ? 'timeline.less' : 'timeline.more')}
        </button>
      )}
    </>
  );
}

/** 投稿の本文。エージェントの文は Markdown、人の指示は打ったままの文字列。 */
function PostBody({ r }: { r: Report }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (r.state === 'instruction') return <InstructionBody text={r.done} />;
  const long = r.done.length > LONG_TEXT;
  return (
    <>
      <div className={`timeline-md ${long && !open ? 'timeline-clamp' : ''}`}>
        <MarkdownBlock source={r.done} root={r.cwd} />
      </div>
      {long && (
        <button className="timeline-more" onClick={() => setOpen(!open)}>
          {t(open ? 'timeline.less' : 'timeline.more')}
        </button>
      )}
    </>
  );
}

function Post({ r, now }: { r: Report; now: number }) {
  const t = useT();
  const lang = useLang((s) => s.lang);
  return (
    <article className={`timeline-post timeline-post-${r.state}`}>
      <div className="timeline-post-head">
        <span className={`timeline-state timeline-state-${r.state}`}>{t(`timeline.state.${r.state}`)}</span>
        {r.title && (
          // 投稿元セッション。セッションが消えても投稿時の名前が残る
          <span className="timeline-post-author" title={`${r.title} (${r.term})`}>
            <span className={`codicon ${r.kind === 'sdk' ? 'codicon-comment-discussion' : 'codicon-terminal'}`} />
            {r.title}
          </span>
        )}
        <span className="timeline-time" title={new Date(r.ts).toLocaleString()}>
          {t('timeline.ago', { t: formatElapsed(lang, r.ts, now) })}
        </span>
      </div>
      <PostBody r={r} />
    </article>
  );
}

/** 指示 1 件ぶんの投稿 (新しい順、指示が一番下)。 */
function ThreadPosts({ thread, now }: { thread: Thread; now: number }) {
  return (
    <>
      {thread.posts.map((r) => (
        <Post key={r.id} r={r} now={now} />
      ))}
      {thread.instruction && <Post r={thread.instruction} now={now} />}
    </>
  );
}


/**
 * タイムラインビュー: TweetDeck 風に worktree ごとのカラムを横に並べ、各カラムに「人の指示 →
 * エージェントがツールの合間に書いた本文 → ターン最後の報告」を新しい順で流す
 * (収集は server/timeline/capture.ts。エージェントに投稿はさせない)。
 * 過去の指示も畳まずにそのまま並べる。終わったレーンは片付けられる。
 */
export default function TimelineView() {
  const t = useT();
  const reports = useTimeline((s) => s.reports);
  const loaded = useTimeline((s) => s.loaded);
  const load = useTimeline((s) => s.load);
  const sessions = useAgentEvents((s) => s.sessions);
  const sessionsLoaded = useAgentEvents((s) => s.loaded);
  const dismissed = useTimelineView((s) => s.dismissed);
  const dismiss = useTimelineView((s) => s.dismiss);
  const restoreAll = useTimelineView((s) => s.restoreAll);
  const activeOnly = useTimelineView((s) => s.activeOnly);
  const setActiveOnly = useTimelineView((s) => s.setActiveOnly);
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
  const columns = groups.map((g) => {
    const key = normPath(g.cwd);
    const inCwd = Object.values(sessions).filter((s) => normPath(s.cwd) === key);
    // 判断待ち = chat の許可要求・質問 / PTY の確認待ち
    // (CLI も AskUserQuestion / プラン承認はここで答えられる。それ以外の確認は端末へ)
    const sdk = inCwd.filter((s) => (s.requests?.length ?? 0) > 0);
    const pty = inCwd.filter((s) => s.kind === 'pty' && s.status === 'waiting' && !s.requests?.length);
    // 生きているセッションの状態。sessions は cwd しか持たないので agent.status は 'none' 固定でよい
    const status = resolveAgentStatus(sessions, sessionsLoaded, { path: g.cwd, agent: { status: 'none' } });
    const waiting = sdk.length > 0 || pty.length > 0;
    // 片付けたレーンは、新しい投稿・新しいセッション・判断待ちが来たら戻る
    const hidden = !waiting && (dismissed[key] ?? 0) >= (g.latest?.ts ?? g.since);
    return { g, key, sdk, pty, status, waiting, hidden };
  });
  const hiddenCount = columns.filter((c) => c.hidden).length;
  const visible = columns.filter((c) => !c.hidden && (!activeOnly || c.waiting || c.status === 'busy' || c.status === 'waiting'));
  const pending = columns.filter((c) => c.waiting).length;

  const labelOf = (cwd: string) => {
    const hit = findWorktree(cwd);
    return hit ? `${hit.repo.name} / ${hit.worktree.branch ?? '(detached)'}` : cwd.split(/[\\/]/).pop() || cwd;
  };

  const renderColumn = ({ g, key, sdk, pty, status, waiting }: (typeof columns)[number]) => {
    return (
      <section key={g.cwd} className="timeline-column">
        <div className="timeline-column-head">
          <button className="timeline-column-label" title={`${t('timeline.openWorktree')} — ${g.cwd}`} onClick={() => void resolveAndSelect(g.cwd)}>
            {labelOf(g.cwd)}
          </button>
          {waiting && <span className="timeline-column-pending">{t('timeline.pending')}</span>}
          <StatusBadge status={status} compact />
          <button className="icon-btn" title={t('timeline.dismiss')} onClick={() => dismiss(key)}>
            <span className="codicon codicon-archive" />
          </button>
        </div>
        {/* 最新が上に流れるので入力も上: 送った直後のタイムラインが入力欄のすぐ下に出る */}
        <InstructBox cwd={g.cwd} />
        <DecisionCards sdk={sdk} pty={pty} />
        {(status === 'busy' || (status === 'waiting' && !waiting)) && (
          <div className={`timeline-running timeline-running-${status}`}>
            <span className={`codicon ${status === 'busy' ? 'codicon-loading codicon-modifier-spin' : 'codicon-bell'}`} />
            {t(status === 'busy' ? 'timeline.running' : 'status.waiting')}
          </div>
        )}
        <div className="timeline-list">
          {splitThreads(g.history).map((thread) => (
            <ThreadPosts key={(thread.instruction ?? thread.posts[0]).id} thread={thread} now={now} />
          ))}
        </div>
      </section>
    );
  };

  return (
    <div className="monitor-view">
      <div className="monitor-header">
        <span className="codicon codicon-comment-discussion" />
        <span className="monitor-header-title">{t('timeline.title')}</span>
        <span className="monitor-header-count">{t('timeline.count', { n: visible.length, d: pending })}</span>
        <span className="monitor-header-spacer" />
        <span className="vnc-view-actions">
          {hiddenCount > 0 && (
            <button className="timeline-restore" onClick={restoreAll}>
              {t('timeline.restore', { n: hiddenCount })}
            </button>
          )}
          <button className={`icon-btn ${activeOnly ? 'active' : ''}`} aria-pressed={activeOnly} title={t('timeline.activeOnly')} onClick={() => setActiveOnly(!activeOnly)}>
            <span className="codicon codicon-filter" />
          </button>
          <button className="icon-btn" title={t('timeline.close')} onClick={exitTimeline}>
            <span className="codicon codicon-close" />
          </button>
        </span>
      </div>
      {visible.length === 0 ? (
        <div className="placeholder">
          <h2>{t('timeline.title')}</h2>
          <p>{loaded ? t(groups.length === 0 ? 'timeline.empty' : 'timeline.allHidden') : t('common.loading')}</p>
          {groups.length === 0 && <p>{t('timeline.emptyHint')}</p>}
        </div>
      ) : (
        // repos は labelOf が読む。依存に入れるため参照だけしておく
        <div className="timeline-deck" data-repos={repos.length}>
          {visible.map(renderColumn)}
        </div>
      )}
    </div>
  );
}
