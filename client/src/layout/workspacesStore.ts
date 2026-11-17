// ワークスペースの文書 (layout/workspaces.ts) の置き場: 保存・復元と、以前の版の保存データの
// 引き継ぎ、セッション一覧との突き合わせ。文書の規則そのものは workspaces.ts の純関数。
//
// 文書を書き換える入口は applyDoc だけ。書き換えたら保存する。
// (開いているファイルなど worktree ごとの保存スライスの掃除は、ここではなく表示側
//  (WorkspaceArea) が描画のあとに行う — 理由はそちらのコメントに。)

import { create } from 'zustand';
import { sliceIdsWithOpenTabs, TILE_LAYOUT_STORAGE_PREFIX } from '../editorState';
import { normPath } from '../sessionLocate';
import type { TerminalSession } from '../types';
import type { DropZone } from './dropZones';
import { foldLegacyLayout } from './legacyLayout';
import { knownSessionKind } from './sessionKinds';
import { newId } from './splitTree';
import {
  DEFAULT_TILE_VIEW,
  leaves,
  PANE_SIDES,
  sanitize,
  type LeafNode,
  type TileNode,
  type TileOwner,
} from './tileTree';
import {
  activateWorkspace,
  activeWorkspace,
  addWorkspace,
  adoptAll,
  allLeaves,
  closeLeavesWhere,
  dropWorktree,
  emptyDoc,
  focusedOwner,
  migrateLegacy,
  openWorktree,
  ownedSessionIds,
  pruneAll,
  removeWorkspace,
  revealSession,
  revealWorktree,
  sanitizeDoc,
  setShown,
  type WorkspacesDoc,
} from './workspaces';

const STORAGE_KEY = 'prontella.workspaces';
/** ワークスペースを保存していなかった頃の「選択中の worktree」。 */
const LEGACY_SELECTED_KEY = 'prontella.selected';
/** 短いあいだだけ存在した試作版の「並べて開いた worktree 画面」。 */
const LEGACY_VIEWS_KEY = 'prontella.workspace';

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined; // 壊れた JSON / storage unavailable
  }
}

function removeKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
}

function persist(doc: WorkspacesDoc): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(doc));
  } catch {
    // storage full / unavailable — 並びはメモリ上でのみ有効になる
  }
}

// --- 以前の版の保存データ -----------------------------------------------------------

/**
 * その worktree の、以前の版が保存していたタイル一式 (いまの形に寄せたもの)。無ければ null。
 * 読むだけで、保存データは消さない (消すのは、文書に入ったあとの呼び出し側)。
 *
 * `seenIds` / `seenSessions`: いまの文書が既に使っている id と、持っているセッション。
 * 引き継ぐ側がそれらと重ならないようにする。
 */
function readLegacySubtree(
  owner: TileOwner,
  seenIds: Set<string>,
  seenSessions: Set<string>,
): TileNode | null {
  let raw = readJson(TILE_LAYOUT_STORAGE_PREFIX + owner.root);
  // タイルを全部閉じて、worktree に 1 組だったペインだけを残した形 (試作版の一時期に
  // あり得た: root が null で panes がある)。ペインの持ち主になるタイルを 1 枚立てる —
  // 立てないとペインが捨てられ、そこに置いたファイルタブと未保存の編集が、持ち主の id を
  // 失って確認なしに消える。立てておけば sanitize がそのタイルのペインとして引き継ぐ
  if (typeof raw === 'object' && raw !== null) {
    const v = raw as { root?: unknown; panes?: unknown };
    if (v.root === null && typeof v.panes === 'object' && v.panes !== null) {
      raw = { ...v, root: { type: 'leaf', id: newId(), view: DEFAULT_TILE_VIEW, sessions: [], activeSession: null } };
    }
  }
  const layout = sanitize(raw, { fallback: owner, seenIds, seenSessions });
  if (!layout?.root) return null;
  const sliceIds = leaves(layout.root).flatMap((l) => [l.id, ...PANE_SIDES.map((side) => l.panes[side].id)]);
  const withTabs = sliceIdsWithOpenTabs(owner.root, sliceIds);
  return foldLegacyLayout(layout.root, (sliceId) => withTabs.has(sliceId));
}

function idsOf(doc: WorkspacesDoc): Set<string> {
  return new Set([
    ...doc.workspaces.map((w) => w.id),
    ...allLeaves(doc).flatMap((l) => [l.id, ...PANE_SIDES.map((side) => l.panes[side].id)]),
  ]);
}

/**
 * worktree を初めてタイルにするときに引き継ぐタイル一式。その worktree のタイルが
 * どこかのワークスペースに既にあれば null (保存データはそのとき取り込み済み)。
 */
function legacySubtreeFor(doc: WorkspacesDoc, owner: TileOwner): TileNode | null {
  if (allLeaves(doc).some((l) => l.root === owner.root)) return null;
  return readLegacySubtree(owner, idsOf(doc), ownedSessionIds(doc));
}

function isOwnerLike(value: unknown): value is { repoId: string; worktreePath: string } {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { repoId?: unknown; worktreePath?: unknown };
  return typeof v.repoId === 'string' && v.repoId !== '' && typeof v.worktreePath === 'string' && v.worktreePath !== '';
}

/** 試作版の「worktree 画面の木」から、並んでいた worktree を木の順で拾う。 */
function legacyViewOwners(node: unknown, out: TileOwner[] = []): TileOwner[] {
  if (typeof node !== 'object' || node === null) return out;
  const n = node as { type?: unknown; children?: unknown };
  if (n.type === 'leaf' && isOwnerLike(node)) out.push({ repoId: node.repoId, root: node.worktreePath });
  if (n.type === 'split' && Array.isArray(n.children)) for (const c of n.children) legacyViewOwners(c, out);
  return out;
}

/** ワークスペースの保存データがまだ無いとき: 以前の版のデータから最初の文書を作る。 */
function migrate(): WorkspacesDoc {
  const selected = readJson(LEGACY_SELECTED_KEY);
  const focused: TileOwner | null = isOwnerLike(selected)
    ? { repoId: selected.repoId, root: selected.worktreePath }
    : null;
  const open = [...legacyViewOwners(readJson(LEGACY_VIEWS_KEY)), ...(focused ? [focused] : [])];

  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();
  const taken: string[] = [];
  const doc = migrateLegacy({
    open,
    focused,
    subtreeOf: (owner) => {
      const subtree = readLegacySubtree(owner, seenIds, seenSessions);
      if (subtree) taken.push(owner.root);
      return subtree;
    },
  });
  // 取り込んだものは消す (残すと、タイルを全部閉じたあとに開き直したとき、古い並びが
  // もう一度入ってくる)。ほかの worktree の保存データは、開くときまで残しておく。
  persist(doc);
  for (const root of taken) removeKey(TILE_LAYOUT_STORAGE_PREFIX + root);
  removeKey(LEGACY_SELECTED_KEY);
  removeKey(LEGACY_VIEWS_KEY);
  return doc;
}

function load(): WorkspacesDoc {
  if (typeof localStorage === 'undefined') return emptyDoc();
  const saved = readJson(STORAGE_KEY);
  if (saved !== undefined) {
    const doc = sanitizeDoc(saved);
    if (doc) return doc;
  }
  return migrate();
}

// --- ストア -------------------------------------------------------------------------

export const useWorkspaces = create<{
  doc: WorkspacesDoc;
  /**
   * 「フォーカスのあるタイルへ、キーボードの入力先も移してほしい」という要求の通し番号。
   * タイルの中を直接クリックしたときは要らない (ブラウザーが移す) が、左の一覧・通知・
   * コマンドパレット・ワークスペースのタブからタイルへ移ったときは、移さないと打鍵が
   * 前のタイルのターミナルへ入り続ける。値が変わるたびに、フォーカスのあるタイルが応じる。
   */
  focusRequest: number;
}>(() => ({ doc: load(), focusRequest: 0 }));

/** フォーカスのあるタイルへ、キーボードの入力先を移すよう頼む。 */
export function requestTileFocus(): void {
  useWorkspaces.setState((s) => ({ focusRequest: s.focusRequest + 1 }));
}

/** 文書を書き換える唯一の入口。何も変わらなければ (同じ参照が返れば) 何もしない。 */
export function applyDoc(fn: (doc: WorkspacesDoc) => WorkspacesDoc): void {
  const prev = useWorkspaces.getState().doc;
  const next = fn(prev);
  if (next === prev) return;
  useWorkspaces.setState({ doc: next });
  persist(next);
}

export function getDoc(): WorkspacesDoc {
  return useWorkspaces.getState().doc;
}

/** いまフォーカスのある worktree (ワークスペースを出していなければ null)。 */
export function getFocusedOwner(): TileOwner | null {
  return focusedOwner(getDoc());
}

/** フォーカスのある worktree のパス。購読用 (文字列なので、変わったときだけ再描画される)。 */
export function useFocusedRoot(): string | null {
  return useWorkspaces((s) => focusedOwner(s.doc)?.root ?? null);
}

// --- セッション一覧との突き合わせ ---------------------------------------------------

let lastSessions: TerminalSession[] | null = null;
let prunedOnce = false;

/** セッションを「どの worktree のものか」で、文書にあるタイルの root へ対応づける。 */
function located(doc: WorkspacesDoc, sessions: TerminalSession[]) {
  // パスの表記ゆれ (区切り文字・大文字小文字) を吸収して突き合わせ、タイルが持つ表記を返す
  const roots = new Map(allLeaves(doc).map((l) => [normPath(l.root), l.root]));
  return sessions.flatMap((s) => {
    const root = roots.get(normPath(s.cwd));
    return root === undefined ? [] : [{ id: s.id, kind: s.kind, root }];
  });
}

/**
 * セッション一覧が届く / 変わるたびに呼ぶ:
 * - ページを読み込んでから最初の 1 回だけ、もう生きていないセッションをタイルから落とす
 *   (開いている間に終わったセッションは、最後の出力が読めるようタブを残す)
 * - まだ誰も持っていないセッションを、同じ worktree のタイルへ入れる
 */
export function reconcileSessions(sessions: TerminalSession[]): void {
  lastSessions = sessions;
  const prune = !prunedOnce;
  prunedOnce = true;
  applyDoc((doc) => {
    const base = prune ? pruneAll(doc, sessions.map((s) => s.id)) : doc;
    return adoptAll(base, located(base, sessions));
  });
}

/**
 * 行き場の無かったセッションを、いまのタイルへ入れ直す (次の一覧の更新を待たない)。
 * 受け皿が増えたときに呼ぶ: タイルが増えた / ワークスペースを閉じて持ち主がいなくなった /
 * タイルをエージェントのビューにした (エージェントのセッションは、そのビューのタイルに
 * しか入らない)。
 */
export function adoptPending(): void {
  const sessions = lastSessions;
  if (sessions) applyDoc((doc) => adoptAll(doc, located(doc, sessions)));
}

// --- 操作 ---------------------------------------------------------------------------

/**
 * worktree を開く (左の一覧のクリック・デッキのカード・通知・コマンドパレット)。
 * 表示中のワークスペースにその worktree のタイルが無ければ 1 枚並べ、あればそこへ
 * フォーカスを移す。どちらでもワークスペースの表示へ戻る。
 */
export function openWorktreeTile(owner: TileOwner): void {
  let took = false;
  applyDoc((doc) => {
    const subtree = legacySubtreeFor(doc, owner);
    took = subtree !== null;
    return openWorktree(doc, owner, subtree);
  });
  if (took) removeKey(TILE_LAYOUT_STORAGE_PREFIX + owner.root);
  adoptPending();
  requestTileFocus();
}

/**
 * そのセッション / worktree がある場所へ移る (通知・ベル・タイムライン・モニターからの
 * ジャンプ)。セッションを持っているタイルがあればそこへ (ワークスペースをまたいで探し、
 * そのタブが見えるようにする)。無ければ、その worktree のタイルがある場所へ。それも
 * 無ければ、表示中のワークスペースに新しく並べる。
 */
export function revealInWorkspace(owner: TileOwner, sessionId?: string): void {
  let took = false;
  applyDoc((doc) => {
    if (sessionId) {
      // 本体のタブを見せるビュー: エージェントのセッションならエージェント、PTY なら
      // ターミナル (CLI チャットで見ていたタイルは、そのまま CLI チャットで見せる)
      const hit = revealSession(doc, sessionId, (leaf) =>
        knownSessionKind(sessionId) === 'sdk' ? 'chat' : leaf.view === 'cli' ? 'cli' : 'term',
      );
      if (hit) return hit;
    }
    const subtree = legacySubtreeFor(doc, owner);
    took = subtree !== null;
    return revealWorktree(doc, owner, subtree);
  });
  if (took) removeKey(TILE_LAYOUT_STORAGE_PREFIX + owner.root);
  adoptPending();
  requestTileFocus();
}

/** worktree を、ワークスペースのタイル `targetLeafId` の `zone` へ落とす (一覧からのドラッグ)。 */
export function dropWorktreeTile(
  workspaceId: string,
  owner: TileOwner,
  targetLeafId: string | null,
  zone: DropZone,
): void {
  let took = false;
  applyDoc((doc) => {
    const subtree = legacySubtreeFor(doc, owner);
    took = subtree !== null;
    return dropWorktree(doc, workspaceId, owner, targetLeafId, zone, subtree);
  });
  if (took) removeKey(TILE_LAYOUT_STORAGE_PREFIX + owner.root);
  adoptPending();
  requestTileFocus();
}

/** ワークスペースを切り替える (ヘッダーのタブ)。 */
export function switchWorkspace(workspaceId: string): void {
  applyDoc((doc) => activateWorkspace(doc, workspaceId));
  requestTileFocus();
}

/** 空のワークスペースを足して、そこへ切り替える。 */
export function createWorkspace(): void {
  applyDoc(addWorkspace);
}

/**
 * ワークスペースを閉じる。そこにあったタイルは消えるが、セッションは終了させない —
 * 同じ worktree のタイルがほかのワークスペースにあればそこへ入り、無ければその
 * worktree を次に開いたときに入る。
 */
export function closeWorkspace(workspaceId: string): void {
  applyDoc((doc) => removeWorkspace(doc, workspaceId));
  adoptPending();
}

/** ワークスペースを離れる (デッキ / モニター / タイムライン / VNC へ)。中身は残る。 */
export function leaveWorkspaces(): void {
  applyDoc((doc) => setShown(doc, false));
}

/**
 * 条件に合うタイルを全ワークスペースから閉じる (worktree / repo の削除・アーカイブ)。
 * セッションは終了させない — 消えるのは置き場だけ。
 */
export function closeTilesWhere(match: (leaf: LeafNode) => boolean): void {
  applyDoc((doc) => closeLeavesWhere(doc, match));
}

/** 表示中のワークスペースに、その worktree のタイルがあるか (通知の抑制などに使う)。 */
export function isWorktreeOnScreen(root: string): boolean {
  const doc = getDoc();
  if (!doc.shown) return false;
  const target = normPath(root);
  return leaves(activeWorkspace(doc).root).some((l) => normPath(l.root) === target);
}
