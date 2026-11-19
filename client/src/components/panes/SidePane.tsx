// タイルの右ペイン / 下ペインの中身。タイル 1 枚ごとにその中の右端と下端に付く、開閉できる
// 置き場で、**タイルのパネルを切り替えても表示しっぱなしにしたいタブ** (エージェントや
// ターミナル) をここへ移して固定する。
//
// タイルの本体と違いビューを持たず、種類の混ざったタブを 1 つのタブ列に並べる:
//
//   ターミナル (TUI)        … キー = セッション id / 中身 = worktree の層が描く XTermView
//   エージェント (SDK)      … キー = セッション id / 中身 = 同 ChatView
//   CLI の Claude (チャット) … キー = セッション id / 中身 = 同 ChatView
//   ファイル / プレビュー    … キー = `editor:<path>` / `preview:<path>` / 中身 = usePaneFiles
//
// タブの層 (グループ分割・タブ DnD・均等割り・永続化) は全パネル共通の SessionTabsPanel。
// ここは「タブの種類ごとの見た目と後始末」と「よそのパネルのタブの引き取り方」だけを
// 差し込む。セッションの中身は worktree の層 (SessionContents) が描くので、タイルの本体から
// ここへ動かしてもターミナルもチャットも作り直されない。
//
// 持ち主は 2 つに分かれる (タイルの本体と同じ分業): セッションは tileTree の
// leaf.panes[side].sessions、ファイルタブはこのペインのファイル状態 (usePaneFiles)。

import { useEffect, useMemo } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { resolveAndSelect } from '../../agentEvents';
import { useT } from '../../i18n';
import type { ResumeAs } from '../../layout/allSessions';
import { usePaneTabCounts } from '../../layout/paneTabCounts';
import { fileRefOfKey, paneSessionView } from '../../layout/paneTabs';
import type { PaneSide, PaneState } from '../../layout/tileTree';
import type { TileActions } from '../../layout/tileActions';
import { isMarkdownPath } from '../../markdown/paths';
import type { SessionHistoryEntry, TerminalSession } from '../../types';
import { basename } from '../editorTabs';
import { SessionHistoryList, SessionHistoryMenu, useSessionHistory } from '../SessionHistory';
import StatusBadge from '../StatusBadge';
import { contentKey } from '../tabs/SessionContents';
import SessionTabsPanel from '../tabs/SessionTabsPanel';
import TermActivityFooter from '../TermActivityFooter';
import { usePaneFiles } from './usePaneFiles';

// タブ列の「+」: ペインは種類を選んで開く。モジュールトップレベルに置く
// (親の再レンダーで identity が変わるとメニューが閉じる。pj-client-ui-state §1)。
function NewTabMenu({
  busy,
  onShell,
  onClaude,
  onAgent,
}: {
  busy: boolean;
  onShell: () => void;
  onClaude: () => void;
  onAgent: () => void;
}) {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="icon-btn" title={t('pane.newTabTooltip')} disabled={busy}>
          <span className="codicon codicon-add" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DropdownMenuItem onSelect={onShell}>
          <span className="codicon codicon-terminal" />
          {t('pane.menuShell')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onClaude}>
          <span className="codicon codicon-sparkle" />
          {t('pane.menuClaude')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onAgent}>
          <span className="codicon codicon-comment-discussion" />
          {t('pane.menuAgent')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const SESSION_ICON = {
  term: 'codicon-terminal',
  chat: 'codicon-comment-discussion',
  // TUI のタブと見分けられるよう、タイルのタブ (codicon-terminal) とは変えてある
  cli: 'codicon-robot',
} as const;

export default function SidePane({
  leafId,
  side,
  root,
  pane,
  sessions,
  actions,
  visible,
}: {
  /** このペインが付いているタイル。 */
  leafId: string;
  side: PaneSide;
  /** worktree パス。 */
  root: string;
  pane: PaneState;
  sessions: TerminalSession[] | null;
  actions: TileActions;
  /** このタイルのワークスペースが画面に出ているか (裏に回っていれば、開いていても見えていない)。 */
  visible: boolean;
}) {
  const t = useT();
  const files = usePaneFiles(root, pane.id);
  const live = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);
  const viewOf = (id: string) => paneSessionView(id, live, pane.cliViews);

  // セッションの持ち主はレイアウト、ファイルタブの持ち主は files。タブ層から見れば
  // どちらも「このペインが持っているキー」で、並びと分割はタブ層が決める。
  const ownedIds = [...pane.sessions, ...files.keys];

  // タブの枚数をタイルのヘッダー (開閉ボタン) へ知らせる。閉じているあいだも中身は
  // 生きているので、何枚あるかをボタンに出す。
  const count = ownedIds.length;
  const setCount = usePaneTabCounts((s) => s.setCount);
  const clearCount = usePaneTabCounts((s) => s.clearCount);
  useEffect(() => {
    setCount(pane.id, count);
  }, [pane.id, count, setCount]);
  useEffect(() => () => clearCount(pane.id), [pane.id, clearCount]);

  // 以前のセッション (この worktree の会話)。ペインは種類の混ざる置き場なので、
  // 続きを CLI とエージェントのどちらで開くかは一覧の行で選ぶ。
  const history = useSessionHistory(root);
  const reloadHistory = history.reload;
  // 空のペインには一覧を出しておく。タブを閉じた直後は「開いています」が再開できる行へ
  // 変わるので、空になった瞬間にも取り直す
  const showsEmpty = pane.open && visible && count === 0;
  useEffect(() => {
    if (showsEmpty) reloadHistory();
  }, [showsEmpty, reloadHistory]);
  const resume = (entry: SessionHistoryEntry, as: ResumeAs) =>
    actions
      .resumeInPane(leafId, side, as, entry.sessionId)
      // 断られる理由 (別のタブが開いている・記録が無い) はサーバーの文言をそのまま見せる
      .catch((e: unknown) =>
        history.fail(t('history.resumeFailed', { message: e instanceof Error ? e.message : String(e) })),
      )
      .finally(reloadHistory);
  const reveal = (entry: SessionHistoryEntry) => {
    if (entry.open) void resolveAndSelect(root, entry.open.id);
  };

  return (
    <div className={`side-pane side-pane-${side}`}>
      <SessionTabsPanel
        scope="pane"
        root={root}
        leafId={pane.id}
        sessions={sessions}
        ownedIds={ownedIds}
        // タイルと違い、ペインは「アクティブなセッション」を外へ知らせる相手がいない
        activeId={null}
        onActivate={() => {}}
        visible={pane.open && visible}
        activateRequest={files.activateRequest}
        onCloseTab={(id) => {
          if (fileRefOfKey(id)) {
            files.remove(id);
            return Promise.resolve();
          }
          return actions.closePaneSession(leafId, side, id);
        }}
        closeConfirm={(id, session) => {
          const ref = fileRefOfKey(id);
          if (ref) {
            // 未保存の編集があるときだけ確認する (FilesTab と同じ文言)
            return files.isDirty(id)
              ? {
                  title: t('files.discardChangesTitle'),
                  message: t('files.discardChangesMessage', { name: basename(ref.path) }),
                  confirmLabel: t('files.discardAndClose'),
                }
              : null;
          }
          if (!session) return null; // 終了済みのタブは確認なしで閉じる
          const view = viewOf(id);
          if (view === 'term') {
            return {
              title: t('term.closeTerminalTitle'),
              message: t('term.closeTerminalMessage'),
              confirmLabel: t('term.closeConfirm'),
            };
          }
          return {
            title: t('chat.closeChatTitle'),
            message: t(view === 'cli' ? 'chat.closeChatMessage' : 'chat.closeChatMessageResumable'),
            confirmLabel: t('chat.closeConfirm'),
          };
        }}
        tabItem={(id, session) => {
          const ref = fileRefOfKey(id);
          if (ref) {
            return {
              key: id,
              scope: 'file',
              label: basename(ref.path),
              title: ref.kind === 'preview' ? t('files.previewTabTitle', { path: ref.path }) : ref.path,
              icon: <span className={`codicon ${ref.kind === 'preview' ? 'codicon-preview' : 'codicon-file'}`} />,
              dirty: files.isDirty(id),
              closeTitle: t('common.close'),
            };
          }
          // 種類がまだ分からない (一覧が届く前 / 終了済みで記録も無い) タブは、種類を
          // 載せられないのでドラッグできない。閉じることはできる
          const view = viewOf(id);
          return {
            key: id,
            scope: view ?? undefined,
            label: session?.title ?? t(view === 'term' || view === null ? 'term.endedLabel' : 'chat.endedLabel'),
            title: session ? `${session.title} — ${session.cwd}` : t('term.sessionEndedTitle'),
            icon: <span className={`codicon ${SESSION_ICON[view ?? 'term']}`} />,
            badge: session ? <StatusBadge status={session.status} dot /> : undefined,
            closeTitle: session
              ? t(view === 'term' ? 'term.closeTerminalTitle' : 'chat.closeChatTitle')
              : t('term.closeTabTitle'),
          };
        }}
        // セッションの中身は worktree の層が描く。ここが描くのはファイルタブだけ
        contentKeyOf={(id) => {
          if (fileRefOfKey(id)) return null;
          const view = viewOf(id);
          return view ? contentKey(view, id) : null;
        }}
        renderContent={(id, ctx) =>
          fileRefOfKey(id) ? files.renderTab(id, { visible: ctx.visible, active: ctx.inActiveGroup }) : null
        }
        // よそのパネルの、同じ worktree のタブなら種類を問わず受ける
        // (「よそ」と「同じ worktree」の照合は SessionTabsPanel が済ませている)
        acceptsForeign={() => true}
        onForeignDrop={(drag) => {
          if (drag.scope === 'file') return files.importFrom(drag);
          // CLI チャットで見せていたタブは、ここでも同じ見せ方にする
          actions.moveSession(drag.key, { leafId, pane: side }, { cli: drag.scope === 'cli' });
          return true;
        }}
        renderActions={(group, { busy, launch }) => {
          const activeFile = group.activeKey ? fileRefOfKey(group.activeKey) : null;
          return (
            <>
              {activeFile?.kind === 'editor' && isMarkdownPath(activeFile.path) && (
                <button
                  className="icon-btn"
                  title={t('files.openPreview')}
                  onClick={() =>
                    launch(group.id, () => {
                      files.open({ kind: 'preview', path: activeFile.path });
                      return Promise.resolve();
                    })
                  }
                >
                  <span className="codicon codicon-open-preview" />
                </button>
              )}
              <SessionHistoryMenu
                entries={history.entries}
                busy={busy}
                onOpen={reloadHistory}
                onResume={(entry, as) => launch(group.id, () => resume(entry, as))}
                onReveal={reveal}
              />
              <NewTabMenu
                busy={busy}
                onShell={() => launch(group.id, () => actions.openTerminalInPane(leafId, side))}
                onClaude={() => launch(group.id, () => actions.openTerminalInPane(leafId, side, 'claude'))}
                onAgent={() => launch(group.id, () => actions.openChatInPane(leafId, side))}
              />
              <button
                className="icon-btn"
                title={t('pane.hideTooltip')}
                onClick={() => actions.setPaneOpen(leafId, side, false)}
              >
                <span className={`codicon ${side === 'right' ? 'codicon-chevron-right' : 'codicon-chevron-down'}`} />
              </button>
            </>
          );
        }}
        renderEmpty={(group, { busy, launch }) => (
          <>
            <p>{t('pane.empty')}</p>
            <div className="term-empty-buttons">
              <button disabled={busy} onClick={() => launch(group.id, () => actions.openTerminalInPane(leafId, side))}>
                {t('term.newShellButton')}
              </button>
              <button
                className="claude"
                disabled={busy}
                onClick={() => launch(group.id, () => actions.openTerminalInPane(leafId, side, 'claude'))}
              >
                {t('term.launchClaudeButton')}
              </button>
              <button
                className="claude"
                disabled={busy}
                onClick={() => launch(group.id, () => actions.openChatInPane(leafId, side))}
              >
                {t('pane.newAgentButton')}
              </button>
            </div>
            {history.entries !== null && history.entries.length > 0 && (
              <SessionHistoryList
                entries={history.entries}
                busy={busy}
                onResume={(entry, as) => launch(group.id, () => resume(entry, as))}
                onReveal={reveal}
              />
            )}
          </>
        )}
        renderFooter={(group, active) =>
          group.activeKey && viewOf(group.activeKey) === 'term' ? <TermActivityFooter session={active} /> : null
        }
        strings={{ split: t('pane.splitTooltip'), equalize: t('pane.equalizeTooltip') }}
      />
      {files.message && <div className="side-pane-msg">{files.message}</div>}
      {history.error && <div className="side-pane-msg side-pane-msg-error">{history.error}</div>}
      {files.overlays}
    </div>
  );
}
