// ワークスペースに 1 つの「タブの中身」の層。ターミナル (xterm) とチャットの実体を
// ここが描き、各タブパネル (タイルのターミナル / エージェント / CLI ビュー、右ペイン /
// 下ペイン) は**安定した host div を借りて自分のタブ本文へ取り込むだけ**にする。
//
// 動機: 中身は再マウントに耐えられない (xterm は接続とスクロールバック、チャットは
// 入力中の下書きとスクロール位置を失う。pj-client-ui-state §14)。パネルごとに
// ポータルを持つ作りだと、タブを別のパネルへ動かした瞬間にポータルの持ち主が替わって
// 中身が作り直される。持ち主をパネルの外 (ワークスペース) に固定すれば、タイル ⇔ ペインの
// 移動も host の付け替え (appendChild) にしかならない。
//
// 1 つのワークスペースには別々の worktree のタイルが並ぶので、層は worktree を知らない。
// 中身が要る worktree のパス (チャットの相対リンクの解決先) は、パネルが表示状態と一緒に
// 届ける。
//
// キーは `見せ方:セッション id` (`term:` = TUI、`chat:` = エージェント、`cli:` = CLI の
// Claude をチャット画面で)。同じ PTY が TUI とチャット画面の 2 つの見え方を持てるので、
// セッション id だけでは足りない。
//
// この層が無い場所 (ターミナルモニター / 一時ターミナル) では、SessionTabsPanel が
// これまでどおり自分でポータルを持つ。
//
// ⚠ ここへ移した中身の React イベントは、パネルではなく**この層の親**へ上がる
// (ポータルのイベントは DOM ではなく React の木を辿る)。パネル側が中身のクリックを
// 拾いたいときは、DOM のリスナーを自分の要素に張る (SessionTabsPanel / TileWorkspace)。

import { createContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { EMPTY_PRESENCE, reconcilePresence, type Presence } from '../../layout/contentPresence';
import type { TerminalSession } from '../../types';
import ChatView from '../ChatView';
import XTermView from '../XTermView';

export type SessionContentView = 'term' | 'chat' | 'cli';

export function contentKey(view: SessionContentView, sessionId: string): string {
  return `${view}:${sessionId}`;
}

function parseContentKey(key: string): { view: SessionContentView; id: string } {
  const i = key.indexOf(':');
  return { view: key.slice(0, i) as SessionContentView, id: key.slice(i + 1) };
}

export interface SessionContentState {
  /** このタブが今見えているか (パネルが表示中 && グループのアクティブタブ)。 */
  visible: boolean;
  /** このタブがあるタイルの worktree のパス。 */
  root: string;
  /**
   * 見えるようになったターミナルが入力を取りにいってよいか = そのタイルにフォーカスが
   * あるか。隣のタイル (別の worktree かもしれない) で作業しているときに、こちらへ
   * 遅れて届いたセッションがキー入力を横取りしないようにする。
   */
  autoFocus: boolean;
}

/**
 * このタイルにフォーカスがあるか。タイルの中身 (TileWorkspace) が配り、タブパネルが読んで
 * 上の `autoFocus` にする。タイルの外 (ターミナルモニター / 一時ターミナル) では既定の true。
 */
export const TileFocusContext = createContext(true);

export interface SessionContentLayer {
  /** キーごとに 1 つの安定 host。取り込む側が appendChild する。 */
  hostFor: (key: string) => HTMLDivElement;
  /**
   * パネルが「自分のタブ列にあるキーと、その表示状態」を届ける (パネルごとに全量)。
   * null = パネルが消えた。どのパネルにも無くなったキーの中身は、猶予のあとで捨てる。
   */
  publish: (panelId: string, states: ReadonlyMap<string, SessionContentState> | null) => void;
}

export const SessionContentsContext = createContext<SessionContentLayer | null>(null);

/** タブの移動が別々の描画に割れても中身を捨てないための猶予。 */
const GRACE_MS = 400;

const HIDDEN: SessionContentState = { visible: false, root: '', autoFocus: false };

function sameStates(
  a: ReadonlyMap<string, SessionContentState> | null,
  b: ReadonlyMap<string, SessionContentState> | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [key, s] of a) {
    const o = b.get(key);
    if (!o || o.visible !== s.visible || o.root !== s.root || o.autoFocus !== s.autoFocus) return false;
  }
  return true;
}

// 親の再レンダーで identity が変わると中身が remount されるので、モジュール
// トップレベルに置く (pj-client-ui-state §1)。
function SessionContent({
  view,
  id,
  session,
  state,
}: {
  view: SessionContentView;
  id: string;
  session: TerminalSession | null;
  state: SessionContentState;
}) {
  if (view === 'term') {
    return (
      <XTermView
        id={id}
        claudeMode={session?.claudeDetected ?? false}
        visible={state.visible}
        autoFocus={state.autoFocus}
      />
    );
  }
  return <ChatView id={id} root={state.root} visible={state.visible} />;
}

export function SessionContentsProvider({
  sessions,
  children,
}: {
  /** 全 worktree のセッション (中身へ渡す最新の状態を id で引く)。 */
  sessions: TerminalSession[] | null;
  children: ReactNode;
}) {
  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const panelsRef = useRef(new Map<string, ReadonlyMap<string, SessionContentState>>());
  const presenceRef = useRef<Presence>(EMPTY_PRESENCE);
  // 最後に届いた表示状態。猶予中 (どのパネルにも無いあいだ) はこれで描き続ける —
  // 別パネルへの移動のたびに「見えない」を一度挟むと、ターミナルが表示の切り替え
  // (保留していた出力の書き出し・WebGL の付け外し) を無駄に 1 往復する。
  const lastStatesRef = useRef(new Map<string, SessionContentState>());
  const timerRef = useRef<number | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);

  // 層の操作は ref だけを読み書きするので、identity は最後まで変わらない
  // (変わると全パネルの publish が張り直される)。
  const { layer, dispose } = useMemo(() => {
    const hostFor = (key: string): HTMLDivElement => {
      let el = hostsRef.current.get(key);
      if (!el) {
        el = document.createElement('div');
        el.className = 'term-host';
        hostsRef.current.set(key, el);
      }
      return el;
    };

    const recompute = () => {
      const present = new Set<string>();
      for (const states of panelsRef.current.values()) {
        for (const [key, state] of states) {
          present.add(key);
          lastStatesRef.current.set(key, state);
        }
      }
      const step = reconcilePresence(presenceRef.current, present, performance.now(), GRACE_MS);
      presenceRef.current = step.next;
      for (const key of step.dropped) {
        hostsRef.current.get(key)?.remove();
        hostsRef.current.delete(key);
        lastStatesRef.current.delete(key);
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current =
        step.waitMs === null
          ? null
          : window.setTimeout(() => {
              timerRef.current = null;
              recompute();
            }, step.waitMs);
      bump();
    };

    const publish: SessionContentLayer['publish'] = (panelId, states) => {
      const prev = panelsRef.current.get(panelId) ?? null;
      if (sameStates(prev, states)) return;
      if (states) panelsRef.current.set(panelId, states);
      else panelsRef.current.delete(panelId);
      recompute();
    };

    return {
      layer: { hostFor, publish } satisfies SessionContentLayer,
      dispose: () => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = null;
      },
    };
  }, []);

  useEffect(() => dispose, [dispose]);

  const live = new Map((sessions ?? []).map((s) => [s.id, s]));
  const states = lastStatesRef.current;

  // ポータルの並びはキーで安定させる (並びが変わると再調停で remount されうる。
  // TileGrid / SessionTabsPanel と同じ理由)。
  const keys = [...presenceRef.current.mounted].sort((a, b) => a.localeCompare(b));

  return (
    <SessionContentsContext.Provider value={layer}>
      {children}
      {keys.map((key) => {
        const { view, id } = parseContentKey(key);
        return createPortal(
          <SessionContent
            view={view}
            id={id}
            session={live.get(id) ?? null}
            state={states.get(key) ?? HIDDEN}
          />,
          layer.hostFor(key),
          key,
        );
      })}
    </SessionContentsContext.Provider>
  );
}
