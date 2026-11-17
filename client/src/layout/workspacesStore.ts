// ワークスペースの文書 (layout/workspaces.ts) の置き場: 保存・復元と、画面から外したタイルの
// 取り置き、以前の版の保存データの引き継ぎ、セッション一覧との突き合わせ。文書の規則
// そのものは workspaces.ts の純関数。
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
  findLeaf,
  leaves,
  mapLeaves,
  PANE_SIDES,
  pruneSessions,
  restoreAll,
  sanitize,
  setPaneOpen,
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
  claimSession,
  closeLeavesWhere,
  detachLeavesWhere,
  dropWorktree,
  emptyDoc,
  findWorkspace,
  focusedLeaf,
  focusedOwner,
  joinTrees,
  migrateLegacy,
  openWorktree,
  ownedSessionIds,
  pruneAll,
  removeWorkspace,
  revealSession,
  revealWorktree,
  sanitizeDoc,
  setShown,
  switchToWorktree,
  updateTree,
  type WorkspacesDoc,
} from './workspaces';
import { useWorktreeClick } from './worktreeClick';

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

// --- セッション一覧 (突き合わせ用に覚えておく) --------------------------------------

let lastSessions: TerminalSession[] | null = null;
let prunedOnce = false;

// --- worktree ごとに取ってあるタイル一式 --------------------------------------------
//
// `prontella.tileLayout.<worktree のパス>` には、その worktree の「いま画面に無いタイル」が
// 入っている。次にその worktree のタイルを作るときに、新しいタイルの代わりにこれを入れる。
// 中身は 2 種類:
//
// - **取っておいたタイル** (`parked: true`): ワークスペースを閉じた / repo をアーカイブした /
//   デッキから外したときに、画面から外したタイル。タイルの id がそのままなので、戻せば
//   開いていたファイル・未保存の編集・タブの並び・セッションの持ち主がそのまま戻る。
//   タイルの × で閉じたものは取っておかない (そのタイルを要らないと言っている)。
// - **以前の版の並び** (印なし): レイアウトを worktree ごとに保存していた頃のデータ。
//   タイルは持ち主を持たず、worktree を開くと専用のタイルが何枚も並ぶ形だった。
//   いまの形 (タイル 1 枚 = worktree、常に見せたいものはペイン) に寄せてから入れる
//   (legacyLayout.ts)。

function savedKey(root: string): string {
  return TILE_LAYOUT_STORAGE_PREFIX + root;
}

type Saved =
  | { kind: 'none' } // 何も取っていない
  | { kind: 'broken' } // あるが読めない / 中身が無い (消してよい)
  | { kind: 'tiles'; tree: TileNode; parked: boolean };

/**
 * `seenIds` / `seenSessions`: いまの文書が既に使っている id と、持っているセッション。
 * 読んだ側がそれらと重ならないようにする (取っておいた間に、別のタイルが同じセッションを
 * 引き取っていることがある)。
 */
function readSaved(owner: TileOwner, seenIds: Set<string>, seenSessions: Set<string>): Saved {
  let raw: unknown;
  try {
    const text = localStorage.getItem(savedKey(owner.root));
    if (text === null) return { kind: 'none' };
    raw = JSON.parse(text);
  } catch {
    return { kind: 'broken' };
  }
  if (typeof raw !== 'object' || raw === null) return { kind: 'broken' };
  const v = raw as { root?: unknown; panes?: unknown; parked?: unknown };
  // タイルを全部閉じて、worktree に 1 組だったペインだけを残した形 (試作版の一時期に
  // あり得た: root が null で panes がある)。ペインの持ち主になるタイルを 1 枚立てる —
  // 立てないとペインが捨てられ、そこに置いたファイルタブと未保存の編集が、持ち主の id を
  // 失って確認なしに消える。立てておけば sanitize がそのタイルのペインとして引き継ぐ
  if (v.root === null && typeof v.panes === 'object' && v.panes !== null) {
    raw = { ...v, root: { type: 'leaf', id: newId(), view: DEFAULT_TILE_VIEW, sessions: [], activeSession: null } };
  }
  const layout = sanitize(raw, { fallback: owner, seenIds, seenSessions });
  if (!layout?.root) return { kind: 'broken' };
  if (v.parked === true) return { kind: 'tiles', tree: layout.root, parked: true };
  const sliceIds = leaves(layout.root).flatMap((l) => [l.id, ...PANE_SIDES.map((side) => l.panes[side].id)]);
  const withTabs = sliceIdsWithOpenTabs(owner.root, sliceIds);
  return {
    kind: 'tiles',
    tree: foldLegacyLayout(layout.root, (sliceId) => withTabs.has(sliceId)),
    parked: false,
  };
}

/** 取っておいたタイルを、いまの持ち主といまのセッションに合わせる。 */
function adapt(tree: TileNode, owner: TileOwner): TileNode {
  // repo を登録し直すと id が変わる。タイルはパスを基点に動くので、id は開いた側に揃える
  let out = mapLeaves(tree, (l) =>
    l.repoId === owner.repoId && l.root === owner.root ? l : { ...l, repoId: owner.repoId, root: owner.root },
  );
  // 取っておいた間に終わったセッションは落とす。最初の突き合わせより前 (読み込み直後) は
  // 一覧がまだ無いので落とさない — その突き合わせが落とす
  if (prunedOnce && lastSessions) {
    out = pruneSessions({ version: 2, root: out }, lastSessions.map((s) => s.id)).root ?? out;
  }
  // 全部が畳まれた (ヘッダーだけの) 状態では戻さない
  if (leaves(out).every((l) => l.minimized)) out = restoreAll(out);
  return out;
}

function idsOf(doc: WorkspacesDoc): Set<string> {
  return new Set([
    ...doc.workspaces.map((w) => w.id),
    ...allLeaves(doc).flatMap((l) => [l.id, ...PANE_SIDES.map((side) => l.panes[side].id)]),
  ]);
}

/**
 * これからその worktree のタイルを新しく入れる、というときに使う取り置き。
 * `consume` が真なら、文書へ入れたあとに保存データを消す (2 度入れない / 読めないものを
 * 残さない)。
 *
 * 取っておいたタイルは、その worktree のタイルがほかに残っていても戻す。以前の版の並びは、
 * その worktree のタイルがどこにも無いときだけ引き継ぐ (あるなら、とうに取り込んだあと)。
 */
function takeSaved(doc: WorkspacesDoc, owner: TileOwner): { subtree: TileNode | null; consume: boolean } {
  const saved = readSaved(owner, idsOf(doc), ownedSessionIds(doc));
  if (saved.kind === 'none') return { subtree: null, consume: false };
  if (saved.kind === 'broken') return { subtree: null, consume: true };
  if (!saved.parked && allLeaves(doc).some((l) => l.root === owner.root)) return { subtree: null, consume: false };
  return { subtree: adapt(saved.tree, owner), consume: true };
}

/** 画面から外したタイルを取っておく。既に取ってあるものがあれば、横に足す。 */
function writeParked(root: string, tree: TileNode): void {
  const prev = readJson(savedKey(root));
  let merged = tree;
  if (typeof prev === 'object' && prev !== null && (prev as { parked?: unknown }).parked === true) {
    const old = sanitize(prev)?.root;
    if (old) merged = joinTrees(old, tree);
  }
  try {
    localStorage.setItem(savedKey(root), JSON.stringify({ version: 2, parked: true, root: merged }));
  } catch {
    // storage full / unavailable — 取り置きはできない (タイルは閉じるだけになる)
  }
}

/**
 * その worktree の、取ってあるタイルとペインの id。保存スライスの掃除 (WorkspaceArea) が
 * 「持ち主がいない」と見なして捨てないために使う。
 */
export function savedSliceIds(root: string): string[] {
  const tree = sanitize(readJson(savedKey(root)), { fallback: { repoId: '-', root } })?.root ?? null;
  return leaves(tree).flatMap((l) => [l.id, ...PANE_SIDES.map((side) => l.panes[side].id)]);
}

// --- 最初の読み込み -----------------------------------------------------------------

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
  const consumed: string[] = [];
  const doc = migrateLegacy({
    open,
    focused,
    subtreeOf: (owner) => {
      const saved = readSaved(owner, seenIds, seenSessions);
      if (saved.kind !== 'none') consumed.push(owner.root);
      return saved.kind === 'tiles' ? adapt(saved.tree, owner) : null;
    },
  });
  // 取り込んだものは消す (残すと、タイルを全部閉じたあとに開き直したとき、古い並びが
  // もう一度入ってくる)。ほかの worktree の保存データは、開くときまで残しておく。
  persist(doc);
  for (const root of consumed) removeKey(savedKey(root));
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

// いまセッションを作っている最中の worktree (正規化したパス → 作成中の数)。
const creating = new Map<string, number>();

/**
 * その worktree でセッションを作るあいだ、養子縁組を止める。返り値を呼ぶと再開する
 * (何度呼んでもよい)。
 *
 * サーバーは作成の応答より先に一覧の更新を配る。止めないと、作った側が置き場を名乗る前に
 * 養子縁組がそのセッションをタイルの本体へ入れてしまう。持ち主はすぐ正しい場所へ移るが、
 * その一瞬に本体のタブ列で新しいタブが前面に出て入力を取り、移された直後に元のタブが
 * 取り返す — ペインに作ったターミナルへ打ったつもりのキーが、本体の別のターミナルへ入る
 * (実測 11/11)。作っている間だけ待たせれば、セッションは最初から名乗った場所に現れる。
 */
export function holdAdoption(root: string): () => void {
  const key = normPath(root);
  creating.set(key, (creating.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (creating.get(key) ?? 1) - 1;
    if (left <= 0) creating.delete(key);
    else creating.set(key, left);
    // 待たせていたぶん (同じ worktree で、ちょうどその間に外から作られたもの) を入れる
    adoptPending();
  };
}

/** セッションを「どの worktree のものか」で、文書にあるタイルの root へ対応づける。 */
function located(doc: WorkspacesDoc, sessions: TerminalSession[]) {
  // パスの表記ゆれ (区切り文字・大文字小文字) を吸収して突き合わせ、タイルが持つ表記を返す
  const roots = new Map(allLeaves(doc).map((l) => [normPath(l.root), l.root]));
  return sessions.flatMap((s) => {
    const key = normPath(s.cwd);
    // 作成中の worktree のぶんは、作った側が名乗り終えるまで待たせる (holdAdoption)
    if (creating.has(key)) return [];
    const root = roots.get(key);
    return root === undefined ? [] : [{ id: s.id, kind: s.kind, root }];
  });
}

/**
 * 最初の突き合わせでセッションが全部落ちて空になったペインを、閉じる。
 *
 * 以前の版の並びを引き継ぐと、ターミナルのタイルは「下ペインに開いたターミナル」になる。
 * ところが引き継ぐ時点ではセッションの生死が分からず、サーバーを入れ替えたあとは全部
 * 終わっているのが普通 — そのままだと、空のペインが開いたタイルが並ぶ。
 * ファイルタブが置いてあるペインと、もともと空で開いてあったペインは触らない。
 */
function closePanesEmptiedByPrune(before: WorkspacesDoc, after: WorkspacesDoc): WorkspacesDoc {
  let out = after;
  for (const ws of after.workspaces) {
    const was = findWorkspace(before, ws.id);
    for (const leaf of leaves(ws.root)) {
      const old = findLeaf(was?.root ?? null, leaf.id);
      if (!old) continue;
      const emptied = PANE_SIDES.filter(
        (side) => leaf.panes[side].open && leaf.panes[side].sessions.length === 0 && old.panes[side].sessions.length > 0,
      );
      if (emptied.length === 0) continue;
      const withTabs = sliceIdsWithOpenTabs(leaf.root, emptied.map((side) => leaf.panes[side].id));
      for (const side of emptied) {
        if (withTabs.has(leaf.panes[side].id)) continue;
        out = updateTree(out, ws.id, (root) => setPaneOpen({ version: 2, root }, leaf.id, side, false).root);
      }
    }
  }
  return out;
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
    const base = prune ? closePanesEmptiedByPrune(doc, pruneAll(doc, sessions.map((s) => s.id))) : doc;
    return adoptAll(base, located(base, sessions));
  });
}

/**
 * 行き場の無かったセッションを、いまのタイルへ入れ直す (次の一覧の更新を待たない)。
 * 受け皿が増えたときに呼ぶ: タイルが増えた / タイルを外して持ち主がいなくなった /
 * タイルをエージェントのビューにした (エージェントのセッションは、そのビューのタイルに
 * しか入らない)。
 */
export function adoptPending(): void {
  const sessions = lastSessions;
  if (sessions) applyDoc((doc) => adoptAll(doc, located(doc, sessions)));
}

// --- 操作 ---------------------------------------------------------------------------

/**
 * worktree のタイルを出す。`switching` = その worktree の画面 (ワークスペース) へ切り替える /
 * そうでなければ、表示中のワークスペースに並べる。新しいタイルが入るときは、取ってある
 * タイルがあればそれを戻す。
 */
function placeWorktree(owner: TileOwner, switching: boolean, name: string): void {
  let consume = false;
  applyDoc((doc) => {
    // 新しいタイルが入るのは: 並べるなら表示中のワークスペースに無いとき、切り替えるなら
    // どのワークスペースにも無いとき
    const searched = switching ? allLeaves(doc) : leaves(activeWorkspace(doc).root);
    const inserts = !searched.some((l) => l.root === owner.root);
    const saved = inserts ? takeSaved(doc, owner) : { subtree: null, consume: false };
    consume = saved.consume;
    return switching
      ? switchToWorktree(doc, owner, name, saved.subtree)
      : openWorktree(doc, owner, saved.subtree);
  });
  if (consume) removeKey(savedKey(owner.root));
  adoptPending();
  requestTileFocus();
}

/**
 * worktree を開く (左の一覧のクリック・デッキのカード・コマンドパレット)。動きは設定で
 * 決まる (worktreeClick.ts):
 *
 *   並べる (既定): 表示中のワークスペースにその worktree のタイルが無ければ並べ、あれば
 *                  そこへフォーカスを移す
 *   切り替える:    その worktree の画面 (ワークスペース) へ切り替える。無ければ専用の
 *                  ワークスペースを作る。`name` はそのタブに出す名前 (「repo / ブランチ」)
 *
 * どちらでもワークスペースの表示へ戻る。
 */
export function openWorktreeTile(owner: TileOwner, name = ''): void {
  placeWorktree(owner, useWorktreeClick.getState().mode === 'switch', name);
}

/**
 * worktree を、表示中のワークスペースに並べる。押したときの設定に関係なく並べたい操作
 * (一覧から空のワークスペースへ落とす) が使う。
 */
export function arrangeWorktreeTile(owner: TileOwner): void {
  placeWorktree(owner, false, '');
}

/**
 * そのセッション / worktree がある場所へ移る (通知・ベル・タイムライン・モニターからの
 * ジャンプ)。セッションを持っているタイルがあればそこへ (ワークスペースをまたいで探し、
 * そのタブが見えるようにする)。無ければ、その worktree のタイルがある場所へ — それも
 * 無ければ表示中のワークスペースに並べる — 移ってから、そのセッションをそこで見せる。
 */
export function revealInWorkspace(owner: TileOwner, sessionId?: string): void {
  // 本体のタブを見せるビュー: エージェントのセッションならエージェント、PTY なら
  // ターミナル (CLI チャットで見ていたタイルは、そのまま CLI チャットで見せる)
  const viewFor = (leaf: LeafNode): LeafNode['view'] =>
    sessionId && knownSessionKind(sessionId) === 'sdk' ? 'chat' : leaf.view === 'cli' ? 'cli' : 'term';

  let found = false;
  if (sessionId) {
    applyDoc((doc) => {
      const hit = revealSession(doc, sessionId, viewFor);
      found = hit !== null;
      return hit ?? doc;
    });
  }
  if (!found) {
    let consume = false;
    applyDoc((doc) => {
      const inserts = !allLeaves(doc).some((l) => l.root === owner.root);
      const saved = inserts ? takeSaved(doc, owner) : { subtree: null, consume: false };
      consume = saved.consume;
      return revealWorktree(doc, owner, saved.subtree);
    });
    if (consume) removeKey(savedKey(owner.root));
    adoptPending();
    if (sessionId) {
      applyDoc((doc) => {
        // 戻したタイルや、いまの入れ直しで持ち主が決まっていれば、そこを見せる
        const hit = revealSession(doc, sessionId, viewFor);
        if (hit) return hit;
        // まだ誰も持っていない (エージェントのセッションは、エージェントのビューのタイルが
        // 無いと入らない)。見にきたタイルに持たせて、そこで見せる
        const ws = activeWorkspace(doc);
        const leaf = focusedLeaf(ws);
        const session = lastSessions?.find((s) => s.id === sessionId);
        if (!leaf || !session || normPath(session.cwd) !== normPath(leaf.root)) return doc;
        const claimed = claimSession(doc, ws.id, sessionId, { leafId: leaf.id });
        return revealSession(claimed, sessionId, viewFor) ?? claimed;
      });
    }
  }
  requestTileFocus();
}

/** worktree を、ワークスペースのタイル `targetLeafId` の `zone` へ落とす (一覧からのドラッグ)。 */
export function dropWorktreeTile(
  workspaceId: string,
  owner: TileOwner,
  targetLeafId: string | null,
  zone: DropZone,
): void {
  let consume = false;
  applyDoc((doc) => {
    if (!findWorkspace(doc, workspaceId)) return doc;
    const saved = takeSaved(doc, owner);
    consume = saved.consume;
    return dropWorktree(doc, workspaceId, owner, targetLeafId, zone, saved.subtree);
  });
  if (consume) removeKey(savedKey(owner.root));
  adoptPending();
  requestTileFocus();
}

/**
 * フォーカスのあるタイルをファイルのパネルにする。フォーカスのあるタイルが無い / 既に
 * ファイルのパネルなら何もしない。ファイル検索 (Ctrl+P / Ctrl+Shift+F) を、Git や
 * エージェントのパネルを出しているタイルからも使えるようにするための入口。
 */
export function showFilesInFocusedTile(): void {
  applyDoc((doc) => {
    if (!doc.shown) return doc;
    const ws = activeWorkspace(doc);
    const leaf = focusedLeaf(ws);
    if (!leaf || leaf.view === 'files') return doc;
    return updateTree(doc, ws.id, (root) => root && mapLeaves(root, (l) => (l.id === leaf.id ? { ...l, view: 'files' } : l)));
  });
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

/** ワークスペースを離れる (デッキ / モニター / タイムライン / VNC へ)。中身は残る。 */
export function leaveWorkspaces(): void {
  applyDoc((doc) => setShown(doc, false));
}

/**
 * 条件に合うタイルを全ワークスペースから**閉じて捨てる** (worktree を削除したとき)。
 * セッションは終了させない — 消えるのは置き場だけ。
 */
export function closeTilesWhere(match: (leaf: LeafNode) => boolean): void {
  applyDoc((doc) => closeLeavesWhere(doc, match));
}

/**
 * 条件に合うタイルを全ワークスペースから**外して、取っておく** (ワークスペースを閉じた /
 * repo をアーカイブした / デッキから外した)。その worktree を次に開いたとき、取っておいた
 * タイルが戻る — 開いていたファイルも、未保存の編集も、セッションのタブも。
 * セッションは終了させない。持ち主がいなくなったぶんは、同じ worktree のタイルが
 * ほかに残っていればそこへ入る。
 */
export function parkTilesWhere(match: (leaf: LeafNode) => boolean): void {
  let detached = new Map<string, TileNode>();
  applyDoc((doc) => {
    const result = detachLeavesWhere(doc, match);
    detached = result.detached;
    return result.doc;
  });
  for (const [root, tree] of detached) writeParked(root, tree);
  adoptPending();
}

/**
 * ワークスペースを閉じる。そこにあったタイルは取っておく (parkTilesWhere) ので、同じ
 * worktree を開けば戻る。
 */
export function closeWorkspace(workspaceId: string): void {
  const ws = findWorkspace(getDoc(), workspaceId);
  if (!ws) return;
  const ids = new Set(leaves(ws.root).map((l) => l.id));
  if (ids.size > 0) parkTilesWhere((leaf) => ids.has(leaf.id));
  applyDoc((doc) => removeWorkspace(doc, workspaceId));
}

/** 表示中のワークスペースに、その worktree のタイルがあるか (通知の抑制などに使う)。 */
export function isWorktreeOnScreen(root: string): boolean {
  const doc = getDoc();
  if (!doc.shown) return false;
  const target = normPath(root);
  return leaves(activeWorkspace(doc).root).some((l) => normPath(l.root) === target);
}
