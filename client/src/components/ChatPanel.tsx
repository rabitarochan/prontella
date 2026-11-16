import { useCallback, useEffect, useState } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api } from '../api';
import { useT } from '../i18n';
import type { TabDrag } from '../layout/tabDnd';
import type { AgentResumableSession, TerminalSession } from '../types';
import ChatView from './ChatView';
import ClaudeUsageBar from './ClaudeUsageBar';
import StatusBadge from './StatusBadge';
import SessionTabsPanel from './tabs/SessionTabsPanel';

/**
 * タイル内の「エージェント」ビュー (Agent SDK チャット) と「Claude Code (CLI)」ビュー。
 * タブの層 (グループ分割・タブ DnD・均等割り・永続化・安定ホスト) はターミナルと共通の
 * SessionTabsPanel が持ち、ここは **エージェントとしての中身** — ChatView 本体、
 * 新規セッション、以前のセッションの再開 — だけを差し込む。
 *
 * ownedIds は TileWorkspace がセッションの種類で絞って渡す。
 */

// ---- 以前のセッションの一覧 (モジュールトップレベルで定義する — 親の再レンダーで
// identity が変わると subtree が remount される。pj-client-ui-state §1) ----

function ResumeList({
  records,
  busy,
  onResume,
  onDiscard,
}: {
  records: AgentResumableSession[];
  busy: boolean;
  onResume: (deckId: string) => void;
  onDiscard: (deckId: string) => void;
}) {
  const t = useT();
  return (
    <div className="chat-resume-list">
      <div className="chat-resume-title">{t('chat.resumeListTitle')}</div>
      {records.map((record) => (
        <div key={record.deckId} className="chat-resume-item">
          {/* タイトルはどのセッションも同じなので、最初の指示で見分ける */}
          <span className="chat-resume-name" title={`${record.preview || record.title} — ${record.cwd}`}>
            {record.preview || record.title}
          </span>
          <span className="chat-resume-date">{new Date(record.savedAt).toLocaleString()}</span>
          <button className="chat-resume-go" disabled={busy} onClick={() => onResume(record.deckId)}>
            {t('chat.resume')}
          </button>
          <button className="chat-resume-discard" disabled={busy} onClick={() => onDiscard(record.deckId)}>
            {t('chat.discardRecord')}
          </button>
        </div>
      ))}
    </div>
  );
}

/** タブ列の「以前のセッション」ボタン。開くたびに一覧を取り直す。 */
function HistoryMenu({
  records,
  busy,
  onOpen,
  onResume,
  onDiscard,
}: {
  records: AgentResumableSession[];
  busy: boolean;
  onOpen: () => void;
  onResume: (deckId: string) => void;
  onDiscard: (deckId: string) => void;
}) {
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
        <button className="icon-btn" title={t('chat.historyTooltip')}>
          <span className="codicon codicon-history" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="chat-history-menu" onCloseAutoFocus={(e) => e.preventDefault()}>
        {records.length === 0 ? (
          <div className="chat-history-empty">{t('chat.historyEmpty')}</div>
        ) : (
          <ResumeList
            records={records}
            busy={busy}
            onResume={(deckId) => {
              setOpen(false);
              onResume(deckId);
            }}
            onDiscard={onDiscard}
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default function ChatPanel({
  sessions,
  ownedIds,
  activeId,
  visible,
  leafId,
  root,
  onActivate,
  onCloseTab,
  create,
  cli = false,
  contentKeyOf,
  acceptsForeign,
  onForeignDrop,
}: {
  sessions: TerminalSession[] | null;
  ownedIds: string[];
  activeId: string | null;
  /** このビューが表示中か (入力フォーカス制御用) */
  visible: boolean;
  /** タイルの leaf id。タイルバーのスロット (tileBarSlots) の参照キー。 */
  leafId: string;
  /** ワークツリー絶対パス (markdown の相対リンク解決用 / グループツリーの永続化キー) */
  root: string;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => Promise<void>;
  create: (resume?: string) => Promise<void>;
  /** CLI (PTY) の Claude セッションを見せる (再開候補は SDK の記録なので出さない)。 */
  cli?: boolean;
  /** 中身を worktree の SessionContents 層に描かせるときの、層でのキー (SessionTabsPanel 参照)。 */
  contentKeyOf?: (id: string) => string | null;
  /** よそのパネル (別のタイル / ペイン) のタブを受けるか。 */
  acceptsForeign?: (drag: TabDrag) => boolean;
  /** よそのパネルから落とされたタブを引き取る (所有の移転)。 */
  onForeignDrop?: (drag: TabDrag) => boolean | void;
}) {
  const t = useT();
  const [resumable, setResumable] = useState<AgentResumableSession[]>([]);

  const reloadResumable = useCallback(() => {
    if (cli) return;
    api
      .agentResumable(root)
      .then(setResumable)
      .catch(() => {
        // サーバー未対応・一時エラー時はリストなしで良い
      });
  }, [root, cli]);

  // 空状態のあいだは再開候補を出すので、表示のたびに最新化する。タブを閉じた直後に
  // 記録が増えるため、生存セッションの顔ぶれが変わったときも取り直す
  // (サーバーは記録を書いてからセッションの終了を配る)。
  const empty = ownedIds.length === 0;
  const liveKey = (sessions ?? [])
    .filter((s) => s.kind === 'sdk')
    .map((s) => s.id)
    .join(',');
  useEffect(() => {
    if (visible && empty) reloadResumable();
  }, [visible, empty, liveKey, reloadResumable]);

  const discard = (deckId: string) => {
    void api
      .discardAgentRecord(deckId)
      .then(() => setResumable((prev) => prev.filter((r) => r.deckId !== deckId)))
      .catch(() => {
        // 既に消えている等。次の取り直しで揃う
      });
  };

  /** 再開すると記録は新しい id で保存し直されるので、一覧からは先に外しておく。
   *  再開に失敗したら記録は残っているので、一覧を取り直して戻す。 */
  const resume = (deckId: string) => {
    setResumable((prev) => prev.filter((r) => r.deckId !== deckId));
    return create(deckId).catch((err: unknown) => {
      reloadResumable();
      throw err;
    });
  };

  return (
    <SessionTabsPanel
      scope={cli ? 'cli' : 'chat'}
      root={root}
      leafId={leafId}
      sessions={sessions}
      ownedIds={ownedIds}
      activeId={activeId}
      visible={visible}
      // ownedIds はセッション一覧から種類で絞ったもの。一覧が届く前の空配列で
      // グループ分割を畳まないよう、届くまで追従を止める
      ready={sessions !== null}
      onActivate={onActivate}
      onCloseTab={onCloseTab}
      contentKeyOf={contentKeyOf}
      acceptsForeign={acceptsForeign}
      onForeignDrop={onForeignDrop}
      // ヘッダー (タイルバー) には Claude の使用量を出す (ターミナルビューと同じ)
      barContent={<ClaudeUsageBar />}
      closeConfirm={{
        title: t('chat.closeChatTitle'),
        message: t(cli ? 'chat.closeChatMessage' : 'chat.closeChatMessageResumable'),
        confirmLabel: t('chat.closeConfirm'),
      }}
      strings={{ split: t('chat.splitSessionTooltip'), equalize: t('chat.equalizeGroupsTooltip') }}
      tabItem={(id, session) => ({
        key: id,
        label: session?.title ?? t('chat.endedLabel'),
        title: session ? `${session.title} — ${session.cwd}` : t('chat.sessionEndedTitle'),
        icon: <span className={`codicon ${cli ? 'codicon-terminal' : 'codicon-comment-discussion'}`} />,
        badge: session ? <StatusBadge status={session.status} dot /> : undefined,
        closeTitle: session ? t('chat.closeChatTitle') : t('term.closeTabTitle'),
      })}
      renderContent={(id, ctx) => <ChatView id={id} root={root} visible={ctx.visible} />}
      renderActions={(group, { busy, launch }) => (
        <>
          <button
            className="icon-btn term-claude"
            title={t('chat.newSession')}
            disabled={busy}
            onClick={() => launch(group.id, () => create())}
          >
            <span className="codicon codicon-add" />
          </button>
          {!cli && (
            <HistoryMenu
              records={resumable}
              busy={busy}
              onOpen={reloadResumable}
              onResume={(deckId) => launch(group.id, () => resume(deckId))}
              onDiscard={discard}
            />
          )}
        </>
      )}
      renderEmpty={(group, { busy, launch }) => (
        <>
          <p>{t('chat.empty')}</p>
          <div className="term-empty-buttons">
            <button className="claude" disabled={busy} onClick={() => launch(group.id, () => create())}>
              {t('chat.newSession')}
            </button>
          </div>
          {!cli && resumable.length > 0 && (
            <ResumeList
              records={resumable}
              busy={busy}
              onResume={(deckId) => launch(group.id, () => resume(deckId))}
              onDiscard={discard}
            />
          )}
        </>
      )}
    />
  );
}
