import { useT } from '../i18n';
import type { SessionGroupNode } from '../layout/sessionGroups';
import type { SessionGroupsState } from '../layout/sessionGroupsState';
import type { TabDrag } from '../layout/tabDnd';
import type { TerminalSession } from '../types';
import AgentActivityStrip from './AgentActivityStrip';
import ClaudeUsageBar from './ClaudeUsageBar';
import StatusBadge from './StatusBadge';
import SessionTabsPanel from './tabs/SessionTabsPanel';
import XTermView from './XTermView';

/**
 * タイル内の「ターミナル」ビュー。タブの層 (グループ分割・タブ DnD・均等割り・
 * 永続化・安定ホスト) は全セッションパネル共通の SessionTabsPanel が持ち、ここは
 * **ターミナルとしての中身** — xterm 本体、シェル / Claude の起動ボタン、
 * アクティビティバー — だけを差し込む。
 *
 * ターミナルモニター (TerminalMonitorView) と一時ターミナル (ScratchTermModal) も
 * 同じコンポーネントを使う: 所有権の出所が「タイルの leaf.sessions」から
 * 「サーバー上の全 PTY セッション」等に変わるだけで、グループ分割・タブ DnD・
 * 永続化は共通。そのための差し込み口が defaultState / labelOf / preferGroupFor /
 * webglPolicy と create の第 2 引数。
 */
export interface TermCreateContext {
  /** 「+」「✦」を押したグループ。 */
  groupId: string;
  /** そのグループのアクティブなセッション (モニターは cwd をここから取る)。 */
  activeSessionId: string | null;
}

export default function TermPanel({
  root,
  sessions,
  ownedIds,
  activeId,
  visible,
  leafId,
  ready,
  onActivate,
  onCloseTab,
  create,
  defaultState,
  labelOf,
  preferGroupFor,
  webglPolicy = 'visible',
  contentKeyOf,
  acceptsForeign,
  onForeignDrop,
}: {
  /** worktree パス。グループツリーの永続化キー。 */
  root: string;
  sessions: TerminalSession[] | null;
  ownedIds: string[];
  activeId: string | null;
  /** このビューが表示中か (アクティブ端末のフォーカス制御用) */
  visible: boolean;
  /** タイルの leaf id。タイルバーのスロット (tileBarSlots) の参照キー。 */
  leafId: string;
  /** ownedIds が確定しているか (既定 true)。false の間はグループツリーを追従させない。 */
  ready?: boolean;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => Promise<void>;
  create: (run: string | undefined, ctx: TermCreateContext) => Promise<void>;
  /** 永続化された状態が無いときの初期グループ構成 (既定は空グループ 1 つ)。 */
  defaultState?: () => SessionGroupsState | null;
  /** タブ名 (既定はセッションのタイトル)。 */
  labelOf?: (session: TerminalSession) => string;
  /** 新規に現れたセッションの受け皿グループ (null = 「+」を押したグループ / アクティブグループ)。 */
  preferGroupFor?: (sessionId: string, root: SessionGroupNode) => string | null;
  /** WebGL を許すターミナル: 'visible' = 表示中の全グループ (既定)、'activeGroup' =
   *  アクティブグループの 1 枚だけ (グループ数が多い画面向け。上限 ~16/タブ)。 */
  webglPolicy?: 'visible' | 'activeGroup';
  /** 中身を worktree の SessionContents 層に描かせるときの、層でのキー (SessionTabsPanel 参照)。 */
  contentKeyOf?: (id: string) => string | null;
  /** よそのパネル (別のタイル / ペイン) のタブを受けるか。 */
  acceptsForeign?: (drag: TabDrag) => boolean;
  /** よそのパネルから落とされたタブを引き取る (所有の移転)。 */
  onForeignDrop?: (drag: TabDrag) => boolean | void;
}) {
  const t = useT();

  return (
    <SessionTabsPanel
      scope="term"
      root={root}
      leafId={leafId}
      sessions={sessions}
      ownedIds={ownedIds}
      activeId={activeId}
      visible={visible}
      ready={ready}
      onActivate={onActivate}
      onCloseTab={onCloseTab}
      defaultState={defaultState}
      preferGroupFor={preferGroupFor}
      contentKeyOf={contentKeyOf}
      acceptsForeign={acceptsForeign}
      onForeignDrop={onForeignDrop}
      // ヘッダー (タイルバー) にはセッションタブではなく Claude の使用量を出す。
      // タブはグループごとに 1 段下がったため、バーの主ゾーンが空いている。
      barContent={<ClaudeUsageBar />}
      closeConfirm={{
        title: t('term.closeTerminalTitle'),
        message: t('term.closeTerminalMessage'),
        confirmLabel: t('term.closeConfirm'),
      }}
      strings={{ split: t('term.splitTerminalTooltip'), equalize: t('term.equalizeGroupsTooltip') }}
      tabItem={(id, session) => ({
        key: id,
        label: session ? (labelOf ? labelOf(session) : session.title) : t('term.endedLabel'),
        title: session ? `${session.title} — ${session.cwd}` : t('term.sessionEndedTitle'),
        icon: <span className="codicon codicon-terminal" />,
        badge: session ? <StatusBadge status={session.status} dot /> : undefined,
        closeTitle: session ? t('term.closeTerminalTitle') : t('term.closeTabTitle'),
      })}
      renderContent={(id, ctx) => (
        <XTermView
          id={id}
          claudeMode={ctx.session?.claudeDetected ?? false}
          visible={ctx.visible}
          preferWebgl={webglPolicy === 'visible' || ctx.inActiveGroup}
        />
      )}
      renderActions={(group, { busy, launch }) => {
        const start = (run?: string) =>
          launch(group.id, () => create(run, { groupId: group.id, activeSessionId: group.activeKey }));
        return (
          <>
            <button className="icon-btn" title={t('term.newShell')} disabled={busy} onClick={() => start()}>
              <span className="codicon codicon-add" />
            </button>
            <button
              className="icon-btn term-claude"
              title={t('term.launchClaudeTitle')}
              disabled={busy}
              onClick={() => start('claude')}
            >
              ✦
            </button>
          </>
        );
      }}
      renderEmpty={(group, { busy, launch }) => {
        const start = (run?: string) =>
          launch(group.id, () => create(run, { groupId: group.id, activeSessionId: null }));
        return (
          <>
            <p>{t('term.empty')}</p>
            <div className="term-empty-buttons">
              <button disabled={busy} onClick={() => start()}>
                {t('term.newShellButton')}
              </button>
              <button className="claude" disabled={busy} onClick={() => start('claude')}>
                {t('term.launchClaudeButton')}
              </button>
            </div>
          </>
        );
      }}
      renderFooter={(_group, active) => {
        const activity = active?.activity ?? null;
        if (!activity || (activity.tool === null && activity.subagents.length === 0)) return null;
        return (
          <div className="term-statusbar">
            <AgentActivityStrip
              tool={activity.tool}
              toolSince={activity.toolSince}
              subagents={activity.subagents}
            />
          </div>
        );
      }}
    />
  );
}
