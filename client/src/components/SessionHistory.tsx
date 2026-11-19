// 以前のセッション (Claude Code が残している会話) の一覧と、タブ列に置く履歴ボタン。
//
// 一覧は worktree ごと。CLI (ターミナルの Claude Code)・エージェント・VS Code 拡張の
// どれで始めた会話も同じ一覧に並び、行ごとに「どの形で続きを開くか」を選ぶ。
// 置き場 (どのパネル / ペインにタブを作るか) は呼び出し側が決める。
//
// 別のタブが開いている会話は再開させず、そのタブへ案内する — 同じ会話を 2 か所から
// 同時に書くと、続きが枝分かれする (サーバーも同じ理由で断る)。

import { useCallback, useEffect, useRef, useState } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api } from '../api';
import { useT } from '../i18n';
import type { ResumeAs } from '../layout/allSessions';
import type { SessionHistoryEntry } from '../types';

const ERROR_SHOWN_MS = 6_000;
const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export interface SessionHistoryState {
  /** null = まだ取っていない。 */
  entries: SessionHistoryEntry[] | null;
  /** 取得や再開に失敗したときの知らせ (しばらくすると消える)。 */
  error: string | null;
  /** 一覧を取り直す。 */
  reload: () => void;
  fail: (message: string) => void;
}

/** worktree `root` の以前のセッション。取得は reload を呼んだときだけ (開くたびに取り直す)。 */
export function useSessionHistory(root: string): SessionHistoryState {
  const t = useT();
  const [entries, setEntries] = useState<SessionHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 取り直しが重なったとき、古い応答で新しい一覧を上書きしない
  const requestRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    requestRef.current += 1;
    setEntries(null);
  }, [root]);

  useEffect(() => {
    if (error === null) return;
    const timer = setTimeout(() => setError(null), ERROR_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [error]);

  const reload = useCallback(() => {
    const request = (requestRef.current += 1);
    api
      .sessionHistory(root)
      .then((list) => {
        if (requestRef.current === request) setEntries(list);
      })
      .catch((e: unknown) => {
        if (requestRef.current !== request) return;
        setError(tRef.current('history.loadFailed', { message: e instanceof Error ? e.message : String(e) }));
      });
  }, [root]);

  return { entries, error, reload, fail: setError };
}

interface ListProps {
  entries: SessionHistoryEntry[];
  /** タブを作っている最中 (二重に押させない)。 */
  busy: boolean;
  onResume: (entry: SessionHistoryEntry, as: ResumeAs) => void;
  /** 別のタブで開いている会話の、そのタブへ移動する。 */
  onReveal: (entry: SessionHistoryEntry) => void;
}

/** 一覧の本体。モジュールのトップレベルに置く (親の再レンダーで作り直させない。pj-client-ui-state §1)。 */
export function SessionHistoryList({ entries, busy, onResume, onReveal }: ListProps) {
  const t = useT();
  return (
    <div className="chat-resume-list session-history">
      <div className="chat-resume-title">{t('history.title')}</div>
      {entries.map((entry) => {
        const title = entry.title || t('history.untitled');
        return (
          <div key={entry.sessionId} className="chat-resume-item" data-session-id={entry.sessionId}>
            <span className="chat-resume-name" title={title}>
              {title}
            </span>
            <span className="chat-resume-date">{timeFormat.format(entry.updatedAt)}</span>
            {entry.open ? (
              <button className="session-history-open" title={t('history.openTabTooltip')} onClick={() => onReveal(entry)}>
                {t('history.openTab')}
                <span className="codicon codicon-arrow-right" />
              </button>
            ) : (
              <>
                <button
                  className="session-history-go"
                  data-resume-as="cli"
                  title={t('history.asCliTooltip')}
                  disabled={busy}
                  onClick={() => onResume(entry, 'cli')}
                >
                  <span className="codicon codicon-terminal" />
                  {t('history.asCli')}
                </button>
                <button
                  className="session-history-go"
                  data-resume-as="agent"
                  title={t('history.asAgentTooltip')}
                  disabled={busy}
                  onClick={() => onResume(entry, 'agent')}
                >
                  <span className="codicon codicon-comment-discussion" />
                  {t('history.asAgent')}
                </button>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** タブ列の「以前のセッション」ボタン。開くたびに一覧を取り直す。 */
export function SessionHistoryMenu({
  entries,
  busy,
  onOpen,
  onResume,
  onReveal,
}: Omit<ListProps, 'entries'> & { entries: SessionHistoryEntry[] | null; onOpen: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen();
      }}
    >
      <DropdownMenuTrigger asChild>
        <button className="icon-btn" title={t('history.tooltip')} data-session-history>
          <span className="codicon codicon-history" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="chat-history-menu" onCloseAutoFocus={(e) => e.preventDefault()}>
        {entries === null ? (
          <div className="chat-history-empty">{t('history.loading')}</div>
        ) : entries.length === 0 ? (
          <div className="chat-history-empty">{t('history.empty')}</div>
        ) : (
          <SessionHistoryList
            entries={entries}
            busy={busy}
            onResume={(entry, as) => {
              setOpen(false);
              onResume(entry, as);
            }}
            onReveal={(entry) => {
              setOpen(false);
              onReveal(entry);
            }}
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
