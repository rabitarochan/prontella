import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../i18n';
import type { DropZone } from '../../layout/dropZones';
import {
  activateSession,
  allSessionGroups,
  equalizeSessionGroupSizes,
  findSessionGroup,
  groupOfSession,
  moveSessionToGroup,
  reorderSession,
  setSessionGroupSizes,
  splitWithSession,
  syncSessions,
  type SessionGroup,
  type SessionGroupNode,
} from '../../layout/sessionGroups';
import {
  loadSessionGroupsState,
  saveSessionGroupsState,
  sessionGroupsSlot,
  type SessionGroupsState,
} from '../../layout/sessionGroupsState';
import type { TabDrag, TabScope } from '../../layout/tabDnd';
import { useTileBarSlots } from '../../layout/tileBarSlots';
import { useTabGroups } from '../../layout/useTabGroups';
import type { TerminalSession } from '../../types';
import { useConfirm } from '../ConfirmDialog';
import SplitTreeView from '../SplitTreeView';
import SessionGroupPane from './SessionGroupPane';
import type { TabStripItem } from './TabStrip';

/**
 * セッションをタブで並べるパネルの共通実装。**タブの層 (グループ分割・タブ DnD・
 * 均等割り・永続化) だけを持ち、タブの中身は知らない** — 中身は `renderContent` で
 * 差し込む。いまの利用者:
 *
 *   TermPanel  … 中身 = XTermView (worktree のターミナルビュー / ターミナルモニター / 一時ターミナル)
 *   ChatPanel  … 中身 = ChatView  (エージェント = SDK チャット / Claude Code (CLI) ビュー)
 *
 * ファイルパネル (FilesTab + editorGroups) と同じ 2 段構成:
 *
 *   タイルツリー (leaf.sessions = 所有権)
 *     └ セッショングループツリー (layout/sessionGroups.ts = 所有 ID の分割)
 *          └ グループごとのタブ列 (TabStrip) + 本文
 *
 * 所有権はタイルツリー側が持つ。ここは ownedIds を syncSessions で片方向に取り込む
 * だけで、セッションを作る/殺すのは呼び出し側 (useTileLayout のアクション等)。
 *
 * 中身は FilesTab の Monaco と違い再マウントに耐えられない前提で扱う (xterm は
 * WebSocket 再接続とスクロールバック消失、チャットは入力中の下書きとスクロール位置の
 * 消失)。そのため TileGrid.tsx と同じ host-div + createPortal をもう一段導入している:
 * セッションごとに安定した div を 1 つ持ち、中身はそこへポータルする。グループを跨ぐ
 * 移動も分割も appendChild による DOM の移動にしかならないので、インスタンスは生き続ける。
 *
 * 終了したセッションのタブは、所有者が ownedIds に残しているあいだ残る (worktree の
 * ターミナル / エージェントは、最後の出力を確認できるよう手動で閉じるまで残す。
 * ターミナルモニターと CLI ビューは生存セッションだけを渡すので、終了と同時に消える)。
 */

/** タブ列のボタンや空グループの案内が、新規セッションを起こすときに使う文脈。 */
export interface SessionPanelActions {
  busy: boolean;
  /**
   * `fn` (セッションを作る非同期処理) を走らせ、できたセッションを `groupId` の
   * グループへ入れる。生成は所有者側を経由して ownedIds として返ってくるので、
   * 押した瞬間に受け皿を覚えておく。
   */
  launch: (groupId: string, fn: () => Promise<void>) => void;
}

export interface SessionContentContext {
  /** このタブが今見えているか (パネルが表示中 && グループのアクティブタブ)。 */
  visible: boolean;
  /** アクティブグループに属しているか。 */
  inActiveGroup: boolean;
  /** 生存セッションの情報。終了済み (タブだけ残っている) なら null。 */
  session: TerminalSession | null;
}

export default function SessionTabsPanel({
  scope,
  root,
  leafId,
  sessions,
  ownedIds,
  activeId,
  visible,
  ready = true,
  onActivate,
  onCloseTab,
  tabItem,
  renderContent,
  renderActions,
  renderEmpty,
  renderFooter,
  closeConfirm,
  barContent,
  strings,
  defaultState,
  preferGroupFor,
}: {
  /** タブ DnD の受け入れ範囲と、永続化スロットを分ける種別。 */
  scope: Exclude<TabScope, 'file'>;
  /** worktree パス。グループツリーの永続化キー。 */
  root: string;
  /** タイルの leaf id。タイルバーのスロット (tileBarSlots) の参照キー。 */
  leafId: string;
  sessions: TerminalSession[] | null;
  ownedIds: string[];
  activeId: string | null;
  /** このパネルが表示中か (アクティブなタブのフォーカス制御用)。 */
  visible: boolean;
  /**
   * ownedIds が確定しているか。false の間はグループツリーを ownedIds へ追従させない。
   * ownedIds をセッション一覧から絞り込むパネルは、一覧が届く前の空配列を「全タブが
   * 消えた」と読むと、保存してあったグループ分割を畳んで上書きしてしまう。
   */
  ready?: boolean;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => Promise<void>;
  /** タブ 1 枚の見た目 (アイコン・名前・バッジ・ツールチップ)。 */
  tabItem: (id: string, session: TerminalSession | null) => TabStripItem;
  /** タブ 1 枚の中身。安定 host へポータルされ、タブを動かしても remount されない。 */
  renderContent: (id: string, ctx: SessionContentContext) => ReactNode;
  /** タブ列の右端に出す、このパネル固有のボタン (新規セッション等)。 */
  renderActions: (group: SessionGroup, actions: SessionPanelActions) => ReactNode;
  /** タブが 1 枚も無いグループの本文 (セッション一覧が届いたあと)。 */
  renderEmpty: (group: SessionGroup, actions: SessionPanelActions) => ReactNode;
  /** グループ本文の下の帯。 */
  renderFooter?: (group: SessionGroup, activeSession: TerminalSession | null) => ReactNode;
  /** 生きているセッションのタブを閉じるときの確認ダイアログ。 */
  closeConfirm: { title: string; message: string; confirmLabel: string };
  /** タイルヘッダーの主ゾーンへ出す内容 (タブはグループごとに 1 段下がったので空いている)。 */
  barContent?: ReactNode;
  strings: { split: string; equalize: string };
  /** 永続化された状態が無いときの初期グループ構成 (既定は空グループ 1 つ)。 */
  defaultState?: () => SessionGroupsState | null;
  /** 新規に現れたセッションの受け皿グループ (null = 「+」を押したグループ / アクティブグループ)。 */
  preferGroupFor?: (sessionId: string, root: SessionGroupNode) => string | null;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();
  const liveMap = useMemo(
    () => new Map((sessions ?? []).map((s) => [s.id, s])),
    [sessions],
  );
  const slot = sessionGroupsSlot(leafId, scope === 'term' ? undefined : scope);

  // Restored exactly once at mount (lazy initializer). Root changes after
  // mount are handled by the root effect below (WorktreeView normally
  // remounts this component via `key`, so that branch is defensive).
  const [initialState] = useState(() => loadSessionGroupsState(root, slot) ?? defaultState?.() ?? null);
  const groupsApi = useTabGroups<string>(initialState);
  const { root: groupRoot, activeGroupId } = groupsApi;

  // ---- コンテンツの安定ホスト ---------------------------------------------

  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const hostFor = useCallback((id: string): HTMLDivElement => {
    let el = hostsRef.current.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'term-host';
      el.dataset.sessionId = id;
      hostsRef.current.set(id, el);
    }
    return el;
  }, []);

  // タブが閉じたセッションの host を捨てる。
  //
  // 捨ててよいのは **所有者もグループツリーも手放した id だけ**。host を本文へ取り込むのは
  // SessionGroupPane で、その基準は「ツリーにある id」。所有 ID だけを基準に捨てると、
  // ownedIds が一時的に空のあいだ (セッション一覧が届く前 = ready が false) に、復元した
  // ツリーのタブの host を捨ててしまう。あとで ownedIds が戻ると host は作り直されるが、
  // ツリーは変わっていないので取り込み直す契機が無く、本文が空のまま残る。
  useEffect(() => {
    const alive = new Set(ownedIds);
    for (const g of allSessionGroups(groupRoot)) for (const id of g.tabs) alive.add(id);
    for (const [id, el] of hostsRef.current) {
      if (!alive.has(id)) {
        el.remove();
        hostsRef.current.delete(id);
      }
    }
  });

  // ---- ownedIds への片方向追従 --------------------------------------------

  // 新規セッションの受け皿にしたいグループ (ボタンを押したグループ)。
  const pendingGroupRef = useRef<string | null>(null);
  const ownedKey = ownedIds.join(',');
  useEffect(() => {
    if (!ready) return;
    const st = groupsApi.stateRef.current;
    const prefer = pendingGroupRef.current ?? st.activeGroupId;
    // ボタンを押した直後の到着はそのグループへ (preferGroupFor より優先)。
    const pending = pendingGroupRef.current;
    const next = syncSessions(st.root, ownedIds, prefer, pending ? undefined : preferGroupFor);
    pendingGroupRef.current = null;
    if (next !== st.root) groupsApi.set(next, { activate: prefer });
    // ownedIds の内容が変わったときだけ走らせる (配列の identity は毎回変わる)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownedKey, ready]);

  // アクティブグループのアクティブタブを所有者 (leaf.activeSession) へ押し上げる。
  // TilePane の集約ステータスと DeckView がこれを見ている。逆向き
  // (leaf.activeSession → グループ) は張らない — 追従は常に片方向。
  const focusedSessionId = findSessionGroup(groupRoot, activeGroupId)?.activeKey ?? null;
  useEffect(() => {
    if (focusedSessionId && focusedSessionId !== activeId) onActivate(focusedSessionId);
    // activeId は「押し上げた結果」なので依存に入れない (入れるとループする。同じタイルの
    // 別ビューのパネルも同じ leaf.activeSession へ押し上げるが、どちらも自分の
    // フォーカスが動いたときにしか走らないので奪い合いにはならない)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedSessionId]);

  // ---- 永続化 --------------------------------------------------------------

  const flush = useCallback(
    (flushRoot: string, flushSlot: string) => {
      const st = groupsApi.stateRef.current;
      saveSessionGroupsState(flushRoot, flushSlot, {
        groups: st.root,
        activeGroupId: st.activeGroupId,
      });
    },
    // groupsApi.stateRef は安定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    flush(root, slot);
  }, [groupRoot, activeGroupId, root, slot, flush]);

  const rootEffectRanRef = useRef(false);
  useEffect(() => {
    const flushRoot = root;
    const flushSlot = slot;
    if (!rootEffectRanRef.current) {
      rootEffectRanRef.current = true;
    } else {
      groupsApi.reset(loadSessionGroupsState(root, slot));
    }
    return () => flush(flushRoot, flushSlot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, slot, flush]);

  // ---- 操作 ---------------------------------------------------------------

  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    void fn().finally(() => setBusy(false));
  };

  const actions: SessionPanelActions = {
    busy,
    launch: (groupId, fn) => {
      pendingGroupRef.current = groupId;
      groupsApi.setActiveGroup(groupId);
      run(fn);
    },
  };

  const closeTab = async (id: string) => {
    if (liveMap.has(id)) {
      const ok = await confirm({ ...closeConfirm, severity: 'danger' });
      if (!ok) return;
    }
    // kill + 所有者からの除去は呼び出し側。グループ側は syncSessions が追従する。
    run(() => onCloseTab(id));
  };

  /** タブストリップへのドロップ: 同一グループ = 並べ替え、別グループ = 移動。
   *  index はドラッグ元タブ込みの並びに対する挿入位置 (同一グループ内で元位置より
   *  右へ挿すときは 1 詰める)。EditorTabsBar/FilesTab と同じ規則。 */
  const dropOnTabStrip = useCallback((dstGroupId: string, index: number, drag: TabDrag) => {
    const st = groupsApi.stateRef.current;
    let at = index;
    if (drag.sourceGroupId === dstGroupId) {
      const g = findSessionGroup(st.root, dstGroupId);
      const from = g?.tabs.indexOf(drag.key) ?? -1;
      if (from === -1) return;
      if (from < at) at -= 1;
      if (from === at) {
        groupsApi.setActiveGroup(dstGroupId);
        return;
      }
      groupsApi.set(
        activateSession(reorderSession(st.root, dstGroupId, drag.key, at), dstGroupId, drag.key),
        { activate: dstGroupId },
      );
      return;
    }
    const after = moveSessionToGroup(st.root, drag.sourceGroupId, drag.key, dstGroupId, at);
    groupsApi.set(after, { activate: dstGroupId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 本文 5 ゾーンへのドロップ: 中央 = そのグループへ移動、上下左右 = その方向へ分割作成。 */
  const dropOnZone = useCallback((dstGroupId: string, zone: DropZone, drag: TabDrag) => {
    const st = groupsApi.stateRef.current;
    if (zone === 'center') {
      if (drag.sourceGroupId === dstGroupId) return;
      groupsApi.set(moveSessionToGroup(st.root, drag.sourceGroupId, drag.key, dstGroupId), {
        activate: dstGroupId,
      });
      return;
    }
    const dir = zone === 'left' || zone === 'right' ? 'row' : 'column';
    const before = zone === 'left' || zone === 'top';
    const { root: after, newGroupId } = splitWithSession(
      st.root,
      dstGroupId,
      dir,
      before,
      drag.key,
      drag.sourceGroupId,
    );
    if (newGroupId) groupsApi.set(after, { activate: newGroupId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** タブバーの分割ボタン: アクティブなタブを右隣の新グループへ移す
   *  (ファイルタブと違い「複製」はできない — 1 セッション = 1 グループ)。 */
  const splitGroup = useCallback((groupId: string) => {
    const st = groupsApi.stateRef.current;
    const g = findSessionGroup(st.root, groupId);
    if (!g?.activeKey) return;
    const { root: after, newGroupId } = splitWithSession(
      st.root,
      groupId,
      'row',
      false,
      g.activeKey,
      groupId,
    );
    if (newGroupId) groupsApi.set(after, { activate: newGroupId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 描画 ---------------------------------------------------------------

  const canEqualize = allSessionGroups(groupRoot).length > 1;

  const renderGroup = (group: SessionGroup) => (
    <SessionGroupPane
      key={group.id}
      scope={scope}
      group={group}
      leafId={leafId}
      items={group.tabs.map((id) => tabItem(id, liveMap.get(id) ?? null))}
      isActiveGroup={group.id === activeGroupId}
      hostFor={hostFor}
      emptyContent={
        sessions === null ? <p>{t('term.connecting')}</p> : renderEmpty(group, actions)
      }
      actions={
        <span className="term-tab-buttons">
          {renderActions(group, actions)}
          {canEqualize && (
            <button
              className="icon-btn"
              title={strings.equalize}
              onClick={() =>
                groupsApi.set(equalizeSessionGroupSizes(groupsApi.stateRef.current.root))
              }
            >
              <span className="codicon codicon-layout" />
            </button>
          )}
          {group.tabs.length > 1 && (
            <button className="icon-btn" title={strings.split} onClick={() => splitGroup(group.id)}>
              <span className="codicon codicon-split-horizontal" />
            </button>
          )}
        </span>
      }
      footer={renderFooter?.(group, (group.activeKey ? liveMap.get(group.activeKey) : null) ?? null)}
      callbacks={{
        onActivate: (id) =>
          groupsApi.set(activateSession(groupsApi.stateRef.current.root, group.id, id), {
            activate: group.id,
          }),
        onCloseTab: (id) => void closeTab(id),
        onDropTab: (index, drag) => dropOnTabStrip(group.id, index, drag),
        onDropZone: (zone, drag) => dropOnZone(group.id, zone, drag),
        onFocusGroup: () => groupsApi.setActiveGroup(group.id),
      }}
    />
  );

  const barSlot = useTileBarSlots((s) => s.slots[leafId] ?? null);

  // ポータルの描画順は木の走査順に依存させず id で安定ソートする
  // (TileGrid.tsx と同じ理由 — タブの並べ替えやグループ間移動で配列の並びが
  // 変わると、React の再調停で中身が remount されうる)。
  //
  // **グループツリーがまだ知らないセッションはポータルしない**。ownedIds は
  // 所有者側で先に増えるので、そのまま描くと「host を作る (detached) → その中で
  // 中身が mount する → 次のコミットで SessionGroupPane の effect が本文へ
  // appendChild する」という順序になり、**DOM から切り離された 0x0 の div の中で
  // 初期化が走る** (xterm で実測 2026-09-15: open 時点で isConnected=false / 実寸 0x0、
  // `.xterm-screen` は既定の 80x24 = 572x360 のまま)。groupRoot が持つ id だけに絞れば、
  // host を本文へ入れる SessionGroupPane の effect (ツリー上こちらより先) が必ず先に
  // 走るので、中身は「接続済み・実寸あり」の div に対して mount される。
  const portalIds = ownedIds
    .filter((id) => groupOfSession(groupRoot, id) !== null)
    .sort((a, b) => a.localeCompare(b));

  // 本文 (コンテンツ) のクリックでそのグループをアクティブにする。中身はここからの
  // ポータルなので、React の合成イベントは SessionGroupPane の <section> を通らず
  // (DOM の祖先 ≠ React イベントの祖先)、こちらへ上がってくる。host から id を引く。
  const focusGroupOfContent = (e: React.MouseEvent) => {
    const host = (e.target as HTMLElement).closest?.<HTMLElement>('.term-host');
    const id = host?.dataset.sessionId;
    if (!id) return;
    const group = groupOfSession(groupsApi.stateRef.current.root, id);
    if (group) groupsApi.setActiveGroup(group.id);
  };

  return (
    <div className={`term-panel session-panel-${scope}`} onMouseDownCapture={focusGroupOfContent}>
      {visible && barSlot && barContent && createPortal(barContent, barSlot)}
      <div className="term-body">
        <SplitTreeView<SessionGroup>
          node={groupRoot}
          gridClass="term-group-grid"
          panelClass="term-group-panel"
          renderLeaf={renderGroup}
          onSizes={(splitId, sizes) =>
            groupsApi.set(setSessionGroupSizes(groupsApi.stateRef.current.root, splitId, sizes))
          }
        />
      </div>
      {portalIds.map((id) => {
        const group = groupOfSession(groupRoot, id);
        return createPortal(
          renderContent(id, {
            visible: visible && group?.activeKey === id,
            inActiveGroup: group?.id === activeGroupId,
            session: liveMap.get(id) ?? null,
          }),
          hostFor(id),
          id,
        );
      })}
      {dialog}
    </div>
  );
}
