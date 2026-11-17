import { useEffect, useMemo, useState } from 'react';
import { findWorktree, resolveAndSelect, useAgentEvents, waitingSessions } from '../agentEvents';
import { formatElapsed, useLang, useT } from '../i18n';
import { notificationPermission, requestNotificationPermission } from '../notify';
import type { TerminalSession } from '../types';

function itemLabel(session: TerminalSession): string {
  const hit = findWorktree(session.cwd);
  if (hit) return `${hit.repo.name} / ${hit.worktree.branch ?? '(detached)'}`;
  return session.cwd.split(/[\\/]/).pop() || session.cwd;
}

/** レールのベル: 要対応キュー (確認待ち/待機中の一覧) と通知設定。 */
export default function AttentionBell() {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const sessions = useAgentEvents((s) => s.sessions);
  const desktopEnabled = useAgentEvents((s) => s.desktopEnabled);
  const soundEnabled = useAgentEvents((s) => s.soundEnabled);
  const setDesktopEnabled = useAgentEvents((s) => s.setDesktopEnabled);
  const setSoundEnabled = useAgentEvents((s) => s.setSoundEnabled);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [permission, setPermission] = useState(notificationPermission());
  // D5: 解決不能は setError (グローバルエラーバー) を使わずここに持つ。パネルを
  // 閉じるまで消えない (成功したポーリングが 4 秒でエラーを消してしまうため)。
  const [locateError, setLocateError] = useState<string | null>(null);

  const waiting = useMemo(() => waitingSessions(sessions), [sessions]);
  const idleAgents = useMemo(
    () =>
      Object.values(sessions)
        .filter((s) => s.status === 'idle' && s.claudeDetected)
        .sort((a, b) => b.statusSince - a.statusSince),
    [sessions],
  );

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [open]);

  // パネルを閉じたら次回開いたときは白紙から (D5 の「閉じるまで消えない」は開いている間の話)
  useEffect(() => {
    if (!open) setLocateError(null);
  }, [open]);

  const pick = async (session: TerminalSession) => {
    const ok = await resolveAndSelect(session.cwd, session.id);
    if (ok) {
      setLocateError(null);
      setOpen(false);
    } else {
      setLocateError(t('deck.locateError', { cwd: session.cwd }));
    }
  };

  const toggleDesktop = async (checked: boolean) => {
    if (!checked) {
      setDesktopEnabled(false);
      return;
    }
    const granted = await requestNotificationPermission();
    setPermission(notificationPermission());
    setDesktopEnabled(granted);
  };

  const renderItem = (session: TerminalSession, dotCls: string) => (
    <button key={session.id} className="bell-item" onClick={() => void pick(session)}>
      <span className={`bell-dot ${dotCls}`} />
      <span className="bell-item-label" title={session.cwd}>
        {itemLabel(session)}
      </span>
      <span className="bell-item-time">{formatElapsed(lang, session.statusSince, now)}</span>
    </button>
  );

  return (
    <div className="bell">
      <button
        className={`icon-btn bell-btn ${waiting.length > 0 ? 'bell-alert' : ''}`}
        title={waiting.length > 0 ? t('bell.tooltipWaiting', { n: waiting.length }) : t('bell.tooltip')}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`codicon ${waiting.length > 0 ? 'codicon-bell-dot' : 'codicon-bell'}`} />
        {waiting.length > 0 && <span className="bell-count">{waiting.length}</span>}
      </button>
      {open && (
        <>
          <div className="bell-overlay" onClick={() => setOpen(false)} />
          <div className="bell-panel">
            {locateError && <div className="bell-error">⚠ {locateError}</div>}
            <div className="bell-section-title">
              {waiting.length > 0
                ? t('bell.waitingSectionCount', { n: waiting.length })
                : t('bell.waitingSection')}
            </div>
            {waiting.length === 0 ? (
              <div className="bell-empty">{t('bell.empty')}</div>
            ) : (
              waiting.map((s) => renderItem(s, 'bell-dot-waiting'))
            )}
            {idleAgents.length > 0 && (
              <>
                <div className="bell-section-title">{t('bell.idleSection', { n: idleAgents.length })}</div>
                {idleAgents.map((s) => renderItem(s, 'bell-dot-idle'))}
              </>
            )}
            <div className="bell-prefs">
              <label>
                <input
                  type="checkbox"
                  checked={desktopEnabled && permission === 'granted'}
                  disabled={permission === 'denied' || permission === 'unsupported'}
                  onChange={(e) => void toggleDesktop(e.target.checked)}
                />
                {t('bell.desktopNotifications')}
              </label>
              {permission === 'denied' && (
                <span className="bell-note">{t('bell.notificationsBlocked')}</span>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={soundEnabled}
                  onChange={(e) => setSoundEnabled(e.target.checked)}
                />
                {t('bell.sound')}
              </label>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
