import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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
import { SessionContentsContext, TileFocusContext, type SessionContentState } from './SessionContents';
import SessionGroupPane from './SessionGroupPane';
import type { TabStripItem } from './TabStrip';

/**
 * タブで並べるパネルの共通実装。**タブの層 (グループ分割・タブ DnD・均等割り・
 * 永続化) だけを持ち、タブの中身は知らない** — 中身は `renderContent` で差し込むか、
 * worktree の SessionContents 層から借りる (`contentKeyOf`)。いまの利用者:
 *
 *   TermPanel  … 中身 = XTermView (worktree のターミナルビュー / ターミナルモニター / 一時ターミナル)
 *   ChatPanel  … 中身 = ChatView  (エージェント = SDK チャット / Claude Code (CLI) ビュー)
 *   SidePane   … 右ペイン / 下ペイン。種類の混ざったタブ (上の全部 + ファイル)
 *
 * ファイルパネル (FilesTab + editorGroups) と同じ 2 段構成:
 *
 *   持ち主 (タイルの leaf.sessions / ペインの sessions = 所有権)
 *     └ グループツリー (layout/sessionGroups.ts = 所有キーの分割)
 *          └ グループごとのタブ列 (TabStrip) + 本文
 *
 * 所有権は持ち主側にある。ここは ownedIds を syncSessions で片方向に取り込む
 * だけで、タブを作る / 閉じる / よそから引き取るのは呼び出し側 (useTileLayout の
 * アクション等)。よそのパネルのタブを落とされたときも、ここは「落とされた場所」を
 * 覚えて `onForeignDrop` へ頼むだけで、タブは ownedIds として戻ってくる。
 *
 * 中身は FilesTab の Monaco と違い再マウントに耐えられない前提で扱う (xterm は
 * WebSocket 再接続とスクロールバック消失、チャットは入力中の下書きとスクロール位置の
 * 消失)。そのためキーごとに安定した div (host) を 1 つ持ち、中身はそこへポータルする。
 * グループを跨ぐ移動も分割も appendChild による DOM の移動にしかならないので、
 * インスタンスは生き続ける。host の持ち主は 2 通り:
 *
 *   contentKeyOf が層のキーを返すタブ … worktree の SessionContents 層 (パネルを
 *     跨いで動かしても生き続ける)
 *   それ以外 … このパネル (renderContent をここからポータルする)
 *
 * 終了したセッションのタブは、所有者が ownedIds に残しているあいだ残る (worktree の
 * ターミナル / エージェントは、最後の出力を確認できるよう手動で閉じるまで残す。
 * ターミナルモニターと CLI ビューは生存セッションだけを渡すので、終了と同時に消える)。
 */

/** タブ列のボタンや空グループの案内が、新規セッションを起こすときに使う文脈。 */
export interface SessionPanelActions {
  busy: boolean;
  /**
   * `fn` (タブを作る非同期処理) を走らせ、できたタブを `groupId` のグループへ入れる。
   * 生成は所有者側を経由して ownedIds として返ってくるので、押した瞬間に受け皿を
   * 覚えておく。
   */
  launch: (groupId: string, fn: () => Promise<void>) => void;
}

export interface SessionContentContext {
  /** このタブが今見えているか (パネルが表示中 && グループのアクティブタブ)。 */
  visible: boolean;
  /** アクティブグループに属しているか。 */
  inActiveGroup: boolean;
  /** 生存セッションの情報。終了済み (タブだけ残っている) / セッションでないタブなら null。 */
  session: TerminalSession | null;
}

export interface CloseConfirm {
  title: string;
  message: string;
  confirmLabel: string;
}

/** よそのパネルから落とされたタブの、到着後の置き方 (置くまで覚えておく)。 */
interface PendingPlacement {
  key: string;
  at: number;
  apply: (root: SessionGroupNode, key: string) => { root: SessionGroupNode; activate: string | null };
}

/** 落とされたタブが到着しないまま、置き方を覚えておく上限。 */
const PLACEMENT_TTL_MS = 3000;
/**
 * 「次に現れたタブはこのグループへ」を覚えておく上限。作成が失敗した / 既にあるタブを
 * 開き直しただけ、等でタブが現れなかったとき、ずっとあとの無関係な到着をそのグループへ
 * 吸い込まないため。エージェントのセッション作成は数秒かかることがあるので長めに取る。
 */
const PENDING_GROUP_TTL_MS = 15_000;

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
  contentKeyOf,
  renderActions,
  renderEmpty,
  renderFooter,
  closeConfirm,
  acceptsForeign,
  onForeignDrop,
  activateRequest,
  barContent,
  strings,
  defaultState,
  preferGroupFor,
}: {
  /**
   * パネルの種類。永続化スロットを分け、タブのドラッグに載る種類の既定になる。
   * 'pane' は種類の混ざるパネル (右ペイン / 下ペイン) で、種類は `tabItem` がタブごとに返す。
   */
  scope: Exclude<TabScope, 'file'> | 'pane';
  /** worktree パス。グループツリーの永続化キーで、タブのドラッグの照合にも使う。 */
  root: string;
  /** 持ち主の id (タイルの leaf id / ペインの id)。タイルバーのスロットと永続化スロットのキー。 */
  leafId: string;
  sessions: TerminalSession[] | null;
  /** 持ち主が持っているタブのキー (セッション id。ペインはファイルタブのキーも混ざる)。 */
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
  /**
   * 中身を worktree の SessionContents 層に描かせるタブの、層でのキー。null を返した
   * タブ (と、層が無い場所の全タブ) はこのパネルが `renderContent` で描く。
   * 層に任せたタブは、よそのパネルへ動かしても中身が作り直されない。
   */
  contentKeyOf?: (id: string) => string | null;
  /** タブ列の右端に出す、このパネル固有のボタン (新規セッション等)。 */
  renderActions: (group: SessionGroup, actions: SessionPanelActions) => ReactNode;
  /** タブが 1 枚も無いグループの本文 (セッション一覧が届いたあと)。 */
  renderEmpty: (group: SessionGroup, actions: SessionPanelActions) => ReactNode;
  /** グループ本文の下の帯。 */
  renderFooter?: (group: SessionGroup, activeSession: TerminalSession | null) => ReactNode;
  /**
   * タブを閉じるときの確認ダイアログ。オブジェクトなら「生きているセッションのタブ」に
   * だけ出す。関数ならタブごとに決める (null = 確認しない)。
   */
  closeConfirm: CloseConfirm | ((id: string, session: TerminalSession | null) => CloseConfirm | null);
  /** よそのパネル (別のタイル / ペイン) から来たタブを受けるか。同じ worktree のものだけが渡る。 */
  acceptsForeign?: (drag: TabDrag) => boolean;
  /**
   * よそのパネルから落とされたタブを引き取る (所有の移転 / ファイルの転送)。落とされた
   * 場所はこちらで覚えてあるので、`drag.key` が ownedIds に現れればそこへ入る。
   * 引き取れなかったら false を返す。
   */
  onForeignDrop?: (drag: TabDrag) => boolean | void;
  /**
   * 既にあるタブを前面に出す要求 (`seq` が変わるたびに 1 回)。グループの中の状態は
   * ここが持っているので、持ち主はこの形でしか頼めない (定義ジャンプで既に開いている
   * ファイルへ飛ぶ、等)。
   */
  activateRequest?: { key: string; seq: number } | null;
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
  // DOM のリスナーや長寿命のコールバックから最新を読むための参照
  const groupsApiRef = useRef(groupsApi);
  groupsApiRef.current = groupsApi;

  // ---- コンテンツの安定ホスト ---------------------------------------------

  const layer = useContext(SessionContentsContext);
  // このパネルのタイルにフォーカスがあるか (タイルの外 = モニター等では常に true)
  const tileFocused = useContext(TileFocusContext);
  const panelId = useId();
  // 層のキー (null = このパネルが描く)。毎レンダー新しい関数が来るので ref で読む。
  const layerKeyRef = useRef<(id: string) => string | null>(() => null);
  layerKeyRef.current = (id) => (layer && contentKeyOf ? contentKeyOf(id) : null);
  const layerRef = useRef(layer);
  layerRef.current = layer;

  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const hostFor = useCallback((id: string): HTMLDivElement => {
    const layerKey = layerKeyRef.current(id);
    if (layerKey && layerRef.current) {
      // 途中から層に任せることになったタブ (種類があとで分かった) は、それまで
      // このパネルが持っていた空の host を捨てる。残すと本文に空の箱が重なる。
      const stale = hostsRef.current.get(id);
      if (stale) {
        stale.remove();
        hostsRef.current.delete(id);
      }
      // 層の host はパネルを跨いで使い回される。タブのキーは持ち主が替わっても
      // 同じ (セッション id) なので、書き込む値も変わらない。
      const el = layerRef.current.hostFor(layerKey);
      if (el.dataset.sessionId !== id) el.dataset.sessionId = id;
      return el;
    }
    let el = hostsRef.current.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'term-host';
      el.dataset.sessionId = id;
      hostsRef.current.set(id, el);
    }
    return el;
  }, []);

  // タブが閉じたときに、このパネルが持つ host を捨てる (層の host は層が捨てる)。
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

  // 層に描かせるタブの表示状態を届ける。対象は「持ち主が持っていて、ツリーにもある」
  // タブ — 下の自前ポータル (portalIds) と同じ条件。ツリーがまだ知らないタブを描かせると、
  // どこにも取り込まれていない host の中で中身が初期化される (portalIds のコメント参照)。
  useLayoutEffect(() => {
    if (!layer) return;
    const owned = new Set(ownedIds);
    const states = new Map<string, SessionContentState>();
    for (const g of allSessionGroups(groupRoot)) {
      for (const id of g.tabs) {
        const key = owned.has(id) ? layerKeyRef.current(id) : null;
        if (key) states.set(key, { visible: visible && g.activeKey === id, root, autoFocus: tileFocused });
      }
    }
    // 内容が前回と同じなら層は何もしない
    layer.publish(panelId, states);
  });
  useLayoutEffect(() => {
    if (!layer) return;
    return () => layer.publish(panelId, null);
  }, [layer, panelId]);

  // ---- ownedIds への片方向追従 --------------------------------------------

  // 新規タブの受け皿にしたいグループ (ボタンを押したグループ / タブを落とされたグループ)。
  const pendingGroupRef = useRef<{ id: string; at: number } | null>(null);
  // よそから落とされたタブの置き方 (並びの位置 / 分割)。到着したら適用する。
  const pendingPlaceRef = useRef<PendingPlacement | null>(null);
  const ownedKey = ownedIds.join(',');
  useEffect(() => {
    if (!ready) return;
    const st = groupsApi.stateRef.current;
    const waiting = pendingGroupRef.current;
    const pending = waiting && performance.now() - waiting.at <= PENDING_GROUP_TTL_MS ? waiting.id : null;
    const prefer = pending ?? st.activeGroupId;
    // ボタンを押した直後の到着はそのグループへ (preferGroupFor より優先)。
    let next = syncSessions(st.root, ownedIds, prefer, pending ? undefined : preferGroupFor);
    let activate = prefer;
    pendingGroupRef.current = null;
    const place = pendingPlaceRef.current;
    if (place) {
      if (groupOfSession(next, place.key)) {
        const placed = place.apply(next, place.key);
        next = placed.root;
        activate = placed.activate ?? activate;
        pendingPlaceRef.current = null;
      } else if (performance.now() - place.at > PLACEMENT_TTL_MS) {
        // 引き取りが成立しなかった。無関係な次の到着に当てないよう捨てる
        pendingPlaceRef.current = null;
      }
    }
    if (next !== st.root) groupsApi.set(next, { activate });
    // ownedIds の内容が変わったときだけ走らせる (配列の identity は毎回変わる)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownedKey, ready]);

  const activateSeq = activateRequest?.seq;
  useEffect(() => {
    if (!activateRequest) return;
    const st = groupsApi.stateRef.current;
    const group = groupOfSession(st.root, activateRequest.key);
    // まだツリーに無いタブ (開いた直後) は、上の追従が入れるときに前面へ出す
    if (group) groupsApi.set(activateSession(st.root, group.id, activateRequest.key), { activate: group.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activateSeq]);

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
      pendingGroupRef.current = { id: groupId, at: performance.now() };
      groupsApi.setActiveGroup(groupId);
      run(fn);
    },
  };

  const closeTab = async (id: string) => {
    const session = liveMap.get(id) ?? null;
    const info = typeof closeConfirm === 'function' ? closeConfirm(id, session) : session ? closeConfirm : null;
    if (info) {
      const ok = await confirm({ ...info, severity: 'danger' });
      if (!ok) return;
    }
    // 中身の後始末 (kill 等) + 所有者からの除去は呼び出し側。グループ側は syncSessions が追従する。
    run(() => onCloseTab(id));
  };

  // ---- タブのドラッグ -----------------------------------------------------
  // dropOnTabStrip / dropOnZone は依存なしの useCallback なので、props は ref で読む。

  const dndRef = useRef({ scope, root, leafId, acceptsForeign, onForeignDrop });
  dndRef.current = { scope, root, leafId, acceptsForeign, onForeignDrop };

  /** このパネル自身のタブか (グループ間の移動・並べ替えとして処理する)。 */
  const isOwnDrag = (drag: TabDrag): boolean => {
    const p = dndRef.current;
    return drag.root === p.root && drag.sourceLeafId === p.leafId && (p.scope === 'pane' || drag.scope === p.scope);
  };

  const acceptsDrag = (drag: TabDrag): boolean => {
    if (isOwnDrag(drag)) return true;
    const p = dndRef.current;
    return drag.root === p.root && !!p.onForeignDrop && (p.acceptsForeign?.(drag) ?? false);
  };

  /** よそのパネルのタブを引き取る。到着したら `apply` の置き方で `dstGroupId` へ入れる。 */
  const adoptForeign = (drag: TabDrag, dstGroupId: string, apply?: PendingPlacement['apply']) => {
    const adopt = dndRef.current.onForeignDrop;
    if (!adopt) return;
    pendingGroupRef.current = { id: dstGroupId, at: performance.now() };
    pendingPlaceRef.current = apply ? { key: drag.key, at: performance.now(), apply } : null;
    groupsApiRef.current.setActiveGroup(dstGroupId);
    if (adopt(drag) === false) {
      pendingGroupRef.current = null;
      pendingPlaceRef.current = null;
    }
  };

  /** タブストリップへのドロップ: 同一グループ = 並べ替え、別グループ = 移動。
   *  index はドラッグ元タブ込みの並びに対する挿入位置 (同一グループ内で元位置より
   *  右へ挿すときは 1 詰める)。EditorTabsBar/FilesTab と同じ規則。 */
  const dropOnTabStrip = useCallback((dstGroupId: string, index: number, drag: TabDrag) => {
    if (!isOwnDrag(drag)) {
      // 到着したタブは受け皿グループの末尾に入るので、落とされた位置へ並べ直す
      adoptForeign(drag, dstGroupId, (tree, key) => ({
        root: activateSession(reorderSession(tree, dstGroupId, key, index), dstGroupId, key),
        activate: dstGroupId,
      }));
      return;
    }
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
    const dir = zone === 'left' || zone === 'right' ? 'row' : 'column';
    const before = zone === 'left' || zone === 'top';
    if (!isOwnDrag(drag)) {
      if (zone === 'center') {
        adoptForeign(drag, dstGroupId);
        return;
      }
      // 受け皿グループへ入ったあと、そこから分割して出す。受け皿が空だった
      // (= 分けても片方が空になるだけ) なら splitWithSession は何もしない
      adoptForeign(drag, dstGroupId, (tree, key) => {
        const holder = groupOfSession(tree, key);
        if (!holder) return { root: tree, activate: null };
        const res = splitWithSession(tree, dstGroupId, dir, before, key, holder.id);
        return { root: res.root, activate: res.newGroupId };
      });
      return;
    }
    const st = groupsApi.stateRef.current;
    if (zone === 'center') {
      if (drag.sourceGroupId === dstGroupId) return;
      groupsApi.set(moveSessionToGroup(st.root, drag.sourceGroupId, drag.key, dstGroupId), {
        activate: dstGroupId,
      });
      return;
    }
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
   *  (ファイルタブと違い「複製」はできない — 1 タブ = 1 グループ)。 */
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
      scope={scope === 'pane' ? undefined : scope}
      root={root}
      group={group}
      leafId={leafId}
      items={group.tabs.map((id) => tabItem(id, liveMap.get(id) ?? null))}
      isActiveGroup={group.id === activeGroupId}
      hostFor={hostFor}
      accepts={acceptsDrag}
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

  // このパネルが描くタブ (層に任せたタブは層が描く)。
  //
  // ポータルの描画順は木の走査順に依存させず id で安定ソートする
  // (TileGrid.tsx と同じ理由 — タブの並べ替えやグループ間移動で配列の並びが
  // 変わると、React の再調停で中身が remount されうる)。
  //
  // **グループツリーがまだ知らないタブはポータルしない**。ownedIds は
  // 所有者側で先に増えるので、そのまま描くと「host を作る (detached) → その中で
  // 中身が mount する → 次のコミットで SessionGroupPane の effect が本文へ
  // appendChild する」という順序になり、**DOM から切り離された 0x0 の div の中で
  // 初期化が走る** (xterm で実測 2026-09-15: open 時点で isConnected=false / 実寸 0x0、
  // `.xterm-screen` は既定の 80x24 = 572x360 のまま)。groupRoot が持つ id だけに絞れば、
  // host を本文へ入れる SessionGroupPane の effect (ツリー上こちらより先) が必ず先に
  // 走るので、中身は「接続済み・実寸あり」の div に対して mount される。
  const portalIds = ownedIds
    .filter((id) => layerKeyRef.current(id) === null && groupOfSession(groupRoot, id) !== null)
    .sort((a, b) => a.localeCompare(b));

  // 本文 (コンテンツ) のクリックでそのグループをアクティブにする。
  //
  // React の onMouseDownCapture ではなく DOM のリスナーで拾う: 中身はポータルで、
  // React のイベントは DOM ではなく React の木を辿る。層に任せた中身のイベントは
  // このパネルを通らず層の親へ上がるので、React 側では拾えない。DOM では host が
  // このパネルの本文の中にあるので、ここへ届く。host から id を引く。
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const onMouseDown = (e: MouseEvent) => {
      const host = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('.term-host');
      const id = host?.dataset.sessionId;
      if (!id) return;
      const api = groupsApiRef.current;
      const group = groupOfSession(api.stateRef.current.root, id);
      if (group) api.setActiveGroup(group.id);
    };
    el.addEventListener('mousedown', onMouseDown, true);
    return () => el.removeEventListener('mousedown', onMouseDown, true);
  }, []);

  return (
    <div className={`term-panel session-panel-${scope}`} ref={panelRef}>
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
