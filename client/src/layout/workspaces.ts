// ワークスペースの集まり。純データ + 純関数 (React なし)。
//
// ワークスペース 1 つ = タイルの木 1 つ (tileTree.ts)。木の中のタイルはそれぞれ worktree を
// 1 つ持ち、別々の worktree のタイルが同じ木に並ぶ。ワークスペースは複数持てて、
// ヘッダーのタブで切り替える。裏に回ったワークスペースの木もそのまま持ち続ける。
//
// 全ワークスペースを 1 つの文書 (WorkspacesDoc) にしているのは、ワークスペースをまたぐ
// 決まりがあるため:
// - セッション (ターミナル / エージェント) の持ち主は、全部の木を通して 1 か所
// - タイル / ペインの id は、全部の木を通して重ならない (Monaco のモデルや保存スライスのキー)
//
// どの操作も「文書 → 文書」で、何も変わらないときは同じ参照を返す (保存と再描画の空振りを
// 増やさない)。保存・復元・セッションの作成や終了といった副作用は workspacesStore.ts。

import type { DropZone } from './dropZones';
import {
  adoptSessions,
  DEFAULT_TILE_VIEW,
  dropSession,
  equalizeSiblingsOf,
  findLeaf,
  insertSubtree,
  leaves,
  makeLeaf,
  moveSessionTo,
  normalize,
  ownerOfSession,
  paneSessionIds,
  PANE_SIDES,
  pruneSessions,
  removeLeaf,
  sanitize,
  setPaneOpen,
  updateLeaf,
  type LeafNode,
  type SessionOwner,
  type TileNode,
  type TileOwner,
} from './tileTree';
import { newId } from './splitTree';

export interface Workspace {
  id: string;
  /** タブに出す名前。既定は連番で、付け替えられる。 */
  name: string;
  root: TileNode | null;
  /** このワークスペースでフォーカスのあるタイル (キー入力やコマンドの宛先)。 */
  focusedLeafId: string | null;
}

export interface WorkspacesDoc {
  version: 1;
  /** 必ず 1 つ以上。並びがタブの並び。 */
  workspaces: Workspace[];
  activeId: string;
  /**
   * ワークスペースを画面に出しているか。false = デッキ / モニター / タイムライン / VNC を
   * 表示中 (ワークスペースの中身は残っていて、戻れば元のまま)。
   */
  shown: boolean;
}

function makeWorkspace(name: string): Workspace {
  return { id: newId(), name, root: null, focusedLeafId: null };
}

/** まだ何も開いていない状態: 空のワークスペースが 1 つ、表示はデッキ。 */
export function emptyDoc(): WorkspacesDoc {
  const first = makeWorkspace('1');
  return { version: 1, workspaces: [first], activeId: first.id, shown: false };
}

export function activeWorkspace(doc: WorkspacesDoc): Workspace {
  return doc.workspaces.find((w) => w.id === doc.activeId) ?? doc.workspaces[0];
}

export function findWorkspace(doc: WorkspacesDoc, workspaceId: string): Workspace | null {
  return doc.workspaces.find((w) => w.id === workspaceId) ?? null;
}

/** 全ワークスペースのタイル (ワークスペースの並び → 木の順)。 */
export function allLeaves(doc: WorkspacesDoc): LeafNode[] {
  return doc.workspaces.flatMap((w) => leaves(w.root));
}

/** そのタイルがあるワークスペース。 */
export function workspaceOfLeaf(doc: WorkspacesDoc, leafId: string): Workspace | null {
  return doc.workspaces.find((w) => findLeaf(w.root, leafId) !== null) ?? null;
}

/** ワークスペース 1 つを書き換える。無い id / 何も変わらないときは同じ参照。 */
export function updateWorkspace(
  doc: WorkspacesDoc,
  workspaceId: string,
  patch: (ws: Workspace) => Workspace,
): WorkspacesDoc {
  let changed = false;
  const workspaces = doc.workspaces.map((w) => {
    if (w.id !== workspaceId) return w;
    const next = patch(w);
    if (next !== w) changed = true;
    return next;
  });
  return changed ? { ...doc, workspaces } : doc;
}

/** ワークスペースの木だけを書き換える (タイルの操作はほぼこれ)。 */
export function updateTree(
  doc: WorkspacesDoc,
  workspaceId: string,
  patch: (root: TileNode | null) => TileNode | null,
): WorkspacesDoc {
  return updateWorkspace(doc, workspaceId, (w) => {
    const root = patch(w.root);
    return root === w.root ? w : { ...w, root };
  });
}

/**
 * フォーカスのあるタイル。保存してある id が木に無ければ (閉じた直後など) 先頭のタイル。
 * タイルが 1 枚も無ければ null。
 */
export function focusedLeaf(ws: Workspace): LeafNode | null {
  const all = leaves(ws.root);
  return all.find((l) => l.id === ws.focusedLeafId) ?? all[0] ?? null;
}

/**
 * いまフォーカスのある worktree: 表示中のワークスペースの、フォーカスのあるタイルの持ち主。
 * ワークスペースを出していない / タイルが無いときは null。左の一覧の強調、Ctrl+P や
 * コマンドパレットの宛先はこれで決める。
 */
export function focusedOwner(doc: WorkspacesDoc): TileOwner | null {
  if (!doc.shown) return null;
  const leaf = focusedLeaf(activeWorkspace(doc));
  return leaf ? { repoId: leaf.repoId, root: leaf.root } : null;
}

// --- ワークスペースの出し入れ ---------------------------------------------------

/** 使われていない最小の番号を名前にする。 */
function nextName(doc: WorkspacesDoc): string {
  const used = new Set(doc.workspaces.map((w) => w.name));
  let n = 1;
  while (used.has(String(n))) n += 1;
  return String(n);
}

/** 空のワークスペースを末尾に足して、そこへ切り替える。 */
export function addWorkspace(doc: WorkspacesDoc): WorkspacesDoc {
  const ws = makeWorkspace(nextName(doc));
  return { ...doc, workspaces: [...doc.workspaces, ws], activeId: ws.id, shown: true };
}

/**
 * ワークスペースを閉じる。タイルは消えるが、そこにあったセッションは誰のものでも
 * なくなるだけ (終了させるのは呼び出し側が決める)。表示中のものを閉じたら直前
 * (先頭なら直後) へ切り替える。最後の 1 つは閉じずに空にする — ワークスペースは必ず 1 つある。
 */
export function removeWorkspace(doc: WorkspacesDoc, workspaceId: string): WorkspacesDoc {
  const idx = doc.workspaces.findIndex((w) => w.id === workspaceId);
  if (idx === -1) return doc;
  if (doc.workspaces.length === 1) {
    const only = doc.workspaces[0];
    if (only.root === null && only.focusedLeafId === null) return doc;
    return { ...doc, workspaces: [{ ...only, root: null, focusedLeafId: null }] };
  }
  const workspaces = doc.workspaces.filter((w) => w.id !== workspaceId);
  const activeId =
    doc.activeId === workspaceId ? (doc.workspaces[idx - 1] ?? doc.workspaces[idx + 1]).id : doc.activeId;
  return { ...doc, workspaces, activeId };
}

/** 名前を付け替える。前後の空白は落とし、空になるなら変えない。 */
export function renameWorkspace(doc: WorkspacesDoc, workspaceId: string, name: string): WorkspacesDoc {
  const next = name.trim();
  if (next === '') return doc;
  return updateWorkspace(doc, workspaceId, (w) => (w.name === next ? w : { ...w, name: next }));
}

/**
 * タブの並びを変える: `workspaceId` を、`targetId` のタブの前 (before) / 後ろへ動かす。
 * 表示中のワークスペースは変わらない。並びが変わらないなら同じ文書を返す。
 */
export function moveWorkspace(
  doc: WorkspacesDoc,
  workspaceId: string,
  targetId: string,
  before: boolean,
): WorkspacesDoc {
  const moving = findWorkspace(doc, workspaceId);
  if (!moving || workspaceId === targetId || !findWorkspace(doc, targetId)) return doc;
  const rest = doc.workspaces.filter((w) => w.id !== workspaceId);
  const at = rest.findIndex((w) => w.id === targetId) + (before ? 0 : 1);
  const workspaces = [...rest.slice(0, at), moving, ...rest.slice(at)];
  return workspaces.every((w, i) => w === doc.workspaces[i]) ? doc : { ...doc, workspaces };
}

/** ワークスペースへ切り替える (デッキ等を出していたら、ワークスペースの表示へ戻る)。 */
export function activateWorkspace(doc: WorkspacesDoc, workspaceId: string): WorkspacesDoc {
  if (!findWorkspace(doc, workspaceId)) return doc;
  if (doc.activeId === workspaceId && doc.shown) return doc;
  return { ...doc, activeId: workspaceId, shown: true };
}

export function setShown(doc: WorkspacesDoc, shown: boolean): WorkspacesDoc {
  return doc.shown === shown ? doc : { ...doc, shown };
}

export function focusLeaf(doc: WorkspacesDoc, workspaceId: string, leafId: string): WorkspacesDoc {
  return updateWorkspace(doc, workspaceId, (w) =>
    w.focusedLeafId === leafId || !findLeaf(w.root, leafId) ? w : { ...w, focusedLeafId: leafId },
  );
}

// --- worktree を開く / 閉じる -----------------------------------------------------

/** 部分木の先頭のタイル (開いた直後にフォーカスを置く先)。 */
function firstLeafOf(node: TileNode): LeafNode {
  return leaves(node)[0];
}

/**
 * worktree を開く (左の一覧のクリック・通知・コマンドパレット)。表示中のワークスペースに
 * その worktree のタイルが…
 * - **ある**: そこへフォーカスを移すだけ (フォーカスが既にその worktree のタイルにあれば
 *   動かさない。複数あれば木の順で先頭)
 * - **無い**: フォーカスのあるタイルの右隣に、新しいタイルを 1 枚並べる
 *
 * どちらでもワークスペースの表示へ戻る。
 *
 * `subtree`: 新しいタイルの代わりに入れるもの。以前の版が worktree ごとに保存していた
 * タイル一式を引き継ぐときに呼び出し側が渡す (その worktree のタイルが無いときしか使わない)。
 */
export function openWorktree(doc: WorkspacesDoc, owner: TileOwner, subtree?: TileNode | null): WorkspacesDoc {
  const ws = activeWorkspace(doc);
  const mine = leaves(ws.root).filter((l) => l.root === owner.root);
  const shown = setShown(doc.activeId === ws.id ? doc : { ...doc, activeId: ws.id }, true);
  if (mine.length > 0) {
    const current = focusedLeaf(ws);
    const target = current && current.root === owner.root ? current : mine[0];
    return updateWorkspace(shown, ws.id, (w) =>
      w.focusedLeafId === target.id ? w : { ...w, focusedLeafId: target.id },
    );
  }
  const added = subtree ?? makeLeaf(DEFAULT_TILE_VIEW, owner);
  return updateWorkspace(shown, ws.id, (w) => {
    const root = insertSubtree(w.root, added, focusedLeaf(w)?.id ?? null);
    return {
      ...w,
      // 足したものが入った行を、等分に分け直す (足すたびに細くならないように)。
      // 引き継いだタイル一式は 1 つのまとまりとして数え、その中の比率は保存どおりに保つ
      root: equalizeSiblingsOf(root, added),
      focusedLeafId: firstLeafOf(added).id,
    };
  });
}

/**
 * その worktree のタイルがある場所へ移る (通知・ベル・タイムラインなど、「そこで起きている
 * ことを見にいく」操作)。openWorktree との違いは、**ほかのワークスペースも探す**こと:
 *
 *   表示中のワークスペースにある → そこへフォーカス
 *   ほかのワークスペースにある   → そのワークスペースへ切り替えてフォーカス
 *   どこにも無い                 → 表示中のワークスペースに新しく並べる
 *
 * 一覧のクリック (openWorktree) がほかのワークスペースを探さないのは、同じ worktree を
 * 別のワークスペースにも並べられるようにするため。
 */
export function revealWorktree(doc: WorkspacesDoc, owner: TileOwner, subtree?: TileNode | null): WorkspacesDoc {
  const has = (w: Workspace) => leaves(w.root).some((l) => l.root === owner.root);
  const here = activeWorkspace(doc);
  if (has(here)) return openWorktree(doc, owner);
  const elsewhere = doc.workspaces.find((w) => w.id !== here.id && has(w));
  if (elsewhere) return openWorktree({ ...doc, activeId: elsewhere.id }, owner);
  return openWorktree(doc, owner, subtree);
}

/**
 * その worktree の画面へ切り替える (一覧のクリックを「切り替え」にしているとき)。
 * ワークスペース 1 つを worktree 1 つの画面として使う動きで、行き先は次の順に決める:
 *
 *   その worktree だけを並べたワークスペースがある → そこへ (表示中のものがそうなら動かない)
 *   ほかの worktree と一緒に並んでいる所にだけある → そこへ (タイルもセッションも既にある)
 *   どこにも無い → 専用のワークスペースを足して、そこへ。表示中のワークスペースが空なら、
 *                  足さずにそこを使う
 *
 * `name`: 足した (使った) ワークスペースのタブに出す名前 (「repo / ブランチ」)。空なら連番の
 * まま。空のワークスペースを使うとき、付け替えてある名前は上書きしない。
 * `subtree` は openWorktree と同じ (取っておいたタイルを戻すとき)。
 */
export function switchToWorktree(
  doc: WorkspacesDoc,
  owner: TileOwner,
  name = '',
  subtree?: TileNode | null,
): WorkspacesDoc {
  const mine = (w: Workspace) => leaves(w.root).filter((l) => l.root === owner.root).length;
  const only = (w: Workspace) => mine(w) > 0 && mine(w) === leaves(w.root).length;
  const here = activeWorkspace(doc);
  const target =
    [here, ...doc.workspaces].find(only) ?? [here, ...doc.workspaces].find((w) => mine(w) > 0);
  if (target) return openWorktree(target.id === doc.activeId ? doc : { ...doc, activeId: target.id }, owner);

  const base = here.root === null ? doc : addWorkspace(doc);
  const label = name.trim();
  const named =
    label === ''
      ? base
      : updateWorkspace(base, activeWorkspace(base).id, (w) => (/^\d+$/.test(w.name) ? { ...w, name: label } : w));
  return openWorktree(named, owner, subtree);
}

/**
 * セッションを持っているタイルへ移る: そのワークスペースへ切り替え、タイルへフォーカスを
 * 移し、そのセッションが見えるようにする (本体のタブなら前面に出してビューを合わせ、
 * ペインにあるならペインを開く)。誰も持っていなければ null。
 *
 * `viewFor`: 本体のタブを見せるビュー (ターミナルかエージェントかは、ここでは分からない)。
 */
export function revealSession(
  doc: WorkspacesDoc,
  sessionId: string,
  viewFor: (leaf: LeafNode) => LeafNode['view'],
): WorkspacesDoc | null {
  for (const ws of doc.workspaces) {
    const owner = ownerOfSession({ version: 2, root: ws.root }, sessionId);
    if (!owner) continue;
    const shown = focusLeaf(activateWorkspace(doc, ws.id), ws.id, owner.leafId);
    const pane = owner.pane;
    return updateTree(shown, ws.id, (root) => {
      if (!root) return root;
      if (pane) return setPaneOpen({ version: 2, root }, owner.leafId, pane, true).root;
      const leaf = findLeaf(root, owner.leafId);
      if (!leaf) return root;
      const view = viewFor(leaf);
      if (leaf.activeSession === sessionId && leaf.view === view) return root;
      return updateLeaf(root, owner.leafId, (l) => ({ ...l, activeSession: sessionId, view }));
    });
  }
  return null;
}

/**
 * worktree を、タイル `targetLeafId` の `zone` へ落とす (左の一覧からのドラッグ)。
 * **いつも新しいタイルを 1 枚作る** — その worktree のタイルが既にあっても足す
 * (同じ worktree を 2 枚並べたいときの入口。既にあるタイルを動かすのはタイルのつまみ)。
 *
 *   上下左右 → target のその側へ分割して入れる
 *   center   → target の右隣へ入れる (target を置き換えない。タイルを消す操作は × だけ)
 *
 * target が無ければ、ワークスペースの末尾へ。落としたタイルへフォーカスを移し、
 * そのワークスペースの表示へ切り替える。`subtree` は openWorktree と同じ。
 */
export function dropWorktree(
  doc: WorkspacesDoc,
  workspaceId: string,
  owner: TileOwner,
  targetLeafId: string | null,
  zone: DropZone,
  subtree?: TileNode | null,
): WorkspacesDoc {
  const ws = findWorkspace(doc, workspaceId);
  if (!ws) return doc;
  const added = subtree ?? makeLeaf(DEFAULT_TILE_VIEW, owner);
  // 落とす先が無いときは zone に意味が無い (何に対しての上下左右か分からない)
  const hasTarget = targetLeafId !== null && findLeaf(ws.root, targetLeafId) !== null;
  const dir = hasTarget && (zone === 'top' || zone === 'bottom') ? 'column' : 'row';
  const before = hasTarget && (zone === 'left' || zone === 'top');
  const next = updateWorkspace(doc, workspaceId, (w) => ({
    ...w,
    root: insertSubtree(w.root, added, targetLeafId, dir, before),
    focusedLeafId: firstLeafOf(added).id,
  }));
  return { ...next, activeId: workspaceId, shown: true };
}

/**
 * タイルを 1 枚閉じる。フォーカスのあるタイルだったら、木の順で直前 (先頭なら直後) へ移す。
 * セッションの終了や確認は呼び出し側 — ここは木から外すだけ。
 */
export function closeLeaf(doc: WorkspacesDoc, workspaceId: string, leafId: string): WorkspacesDoc {
  return updateWorkspace(doc, workspaceId, (w) => {
    if (!w.root || !findLeaf(w.root, leafId)) return w;
    const all = leaves(w.root);
    const idx = all.findIndex((l) => l.id === leafId);
    // 外したあとは必ず normalize を通す: 子が 1 つになった分割が畳まれると、その中身が
    // 親と同じ向きの分割だった場合に入れ子のまま残る (removeLeaf はそこまでは直さない)
    const root = normalize(removeLeaf(w.root, leafId));
    // ほかのタイルにフォーカスがあるなら動かさない
    const focusedLeafId =
      w.focusedLeafId === leafId ? ((all[idx - 1] ?? all[idx + 1])?.id ?? null) : w.focusedLeafId;
    return { ...w, root, focusedLeafId };
  });
}

/**
 * 条件に合うタイルを、全ワークスペースから閉じる (worktree や repo を削除・アーカイブ
 * したとき)。裏のワークスペースにあるものも閉じる。
 */
export function closeLeavesWhere(doc: WorkspacesDoc, match: (leaf: LeafNode) => boolean): WorkspacesDoc {
  let out = doc;
  for (const ws of doc.workspaces) {
    for (const leaf of leaves(ws.root)) {
      if (match(leaf)) out = closeLeaf(out, ws.id, leaf.id);
    }
  }
  return out;
}

/** 木から、条件に合うタイルだけを残す (並びの形は保つ)。1 枚も残らなければ null。 */
function keepLeavesWhere(root: TileNode | null, keep: (leaf: LeafNode) => boolean): TileNode | null {
  let out = root;
  for (const leaf of leaves(root)) {
    if (out && !keep(leaf)) out = removeLeaf(out, leaf.id);
  }
  return normalize(out);
}

/**
 * 条件に合うタイルを全ワークスペースから**外して、取っておく**。外したタイルは worktree
 * ごとの木にまとめて返す (同じワークスペースの中での並びは保つ。別々のワークスペースに
 * あったものは横に並べる)。
 *
 * 「閉じる」(closeLeavesWhere) との違いは、外したタイルを捨てないこと。ワークスペースを
 * 閉じる・repo をアーカイブする、のように「いまは画面から外すが、また開くかもしれない」
 * 操作で使う — 返した木を保存しておき、その worktree を次に開くときに戻せば、タイルの id が
 * そのままなので、開いていたファイル・未保存の編集・タブの並び・セッションの持ち主が戻る。
 */
export function detachLeavesWhere(
  doc: WorkspacesDoc,
  match: (leaf: LeafNode) => boolean,
): { doc: WorkspacesDoc; detached: Map<string, TileNode> } {
  const detached = new Map<string, TileNode>();
  for (const ws of doc.workspaces) {
    const roots = new Set(
      leaves(ws.root)
        .filter(match)
        .map((l) => l.root),
    );
    for (const root of roots) {
      const part = keepLeavesWhere(ws.root, (l) => l.root === root && match(l));
      if (!part) continue;
      const prev = detached.get(root);
      detached.set(root, prev ? joinTrees(prev, part) : part);
    }
  }
  return { doc: closeLeavesWhere(doc, match), detached };
}

/** 2 つの木を横に並べて 1 つにする (取っておいたタイルのまとまりを足し合わせる)。 */
export function joinTrees(a: TileNode, b: TileNode): TileNode {
  const joined: TileNode = { type: 'split', id: newId(), dir: 'row', sizes: [50, 50], children: [a, b] };
  return normalize(joined) ?? joined;
}

// --- セッションの持ち主 -----------------------------------------------------------

/** どこかのタイル (本体かペイン) が持っているセッション id。 */
export function ownedSessionIds(doc: WorkspacesDoc): Set<string> {
  return new Set(allLeaves(doc).flatMap((l) => [...l.sessions, ...paneSessionIds(l)]));
}

/**
 * まだ誰も持っていないセッションを、同じ worktree のタイルへ入れる (tileTree.adoptSessions)。
 * 探す順は、表示中のワークスペース → 残りを並び順。どのワークスペースにもその worktree の
 * タイルが無ければ据え置く (その worktree を開いたときに入る)。
 *
 * 「誰も持っていない」は全ワークスペースを通して数える — 裏のワークスペースのタイルが
 * 持っているセッションを、表のワークスペースが横取りしない。
 */
export function adoptAll(
  doc: WorkspacesDoc,
  sessions: { id: string; kind?: string; root: string }[],
): WorkspacesDoc {
  const owned = ownedSessionIds(doc);
  let pending = sessions.filter((s) => !owned.has(s.id));
  if (pending.length === 0) return doc;
  const order = [activeWorkspace(doc), ...doc.workspaces.filter((w) => w.id !== doc.activeId)];
  let out = doc;
  for (const ws of order) {
    if (pending.length === 0) break;
    const before = ws.root;
    const adopted = adoptSessions({ version: 2, root: before }, pending, focusedLeaf(ws)?.id ?? null).root;
    if (adopted === before) continue;
    out = updateTree(out, ws.id, () => adopted);
    const taken = new Set(leaves(adopted).flatMap((l) => [...l.sessions, ...paneSessionIds(l)]));
    pending = pending.filter((s) => !taken.has(s.id));
  }
  return out;
}

/**
 * セッションの持ち主を、ワークスペース `workspaceId` の `target` へ移す (タブのドラッグ、
 * 新しく作ったセッションの置き場)。ほかのワークスペースが持っていれば、そこからも外す —
 * 持ち主は全ワークスペースを通して 1 か所。
 *
 * 新規作成でも「足す」ではなく「移す」にしてあるのは tileTree.moveSessionTo と同じ理由
 * (作った側が名乗るより先に、養子縁組がどこかへ入れていることがある)。
 */
export function claimSession(
  doc: WorkspacesDoc,
  workspaceId: string,
  sessionId: string,
  target: SessionOwner,
  opts: { cli?: boolean } = {},
): WorkspacesDoc {
  const ws = findWorkspace(doc, workspaceId);
  if (!ws || !findLeaf(ws.root, target.leafId)) return doc;
  let out = doc;
  for (const other of doc.workspaces) {
    if (other.id === workspaceId) continue;
    out = updateTree(out, other.id, (root) => dropSession({ version: 2, root }, sessionId).root);
  }
  return updateTree(out, workspaceId, (root) => moveSessionTo({ version: 2, root }, sessionId, target, opts).root);
}

/** もう生きていないセッション id を、全ワークスペースのタイルとペインから落とす。 */
export function pruneAll(doc: WorkspacesDoc, liveIds: string[]): WorkspacesDoc {
  let out = doc;
  for (const ws of doc.workspaces) {
    out = updateTree(out, ws.id, (root) => pruneSessions({ version: 2, root }, liveIds).root);
  }
  return out;
}

/**
 * worktree ごとの、保存スライスを持ちうる id (タイルとそのペイン)。全ワークスペースを
 * 通して集める — 開いているファイルやタブの並びは worktree のパスごとの文書に、これらの
 * id をキーに保存されていて、ここに無い id のスライスは捨ててよい。
 */
export function sliceIdsByRoot(doc: WorkspacesDoc): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const leaf of allLeaves(doc)) {
    const ids = out.get(leaf.root) ?? [];
    ids.push(leaf.id, ...PANE_SIDES.map((side) => leaf.panes[side].id));
    out.set(leaf.root, ids);
  }
  return out;
}

// --- 保存データ -------------------------------------------------------------------

/** localStorage から読んだ文書の検証。形になっていなければ null。 */
export function sanitizeDoc(value: unknown): WorkspacesDoc | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { version?: unknown; workspaces?: unknown; activeId?: unknown; shown?: unknown };
  if (v.version !== 1 || !Array.isArray(v.workspaces)) return null;

  // id とセッションの持ち主は、全ワークスペースを通して重ならない
  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();
  const workspaces: Workspace[] = [];
  for (const raw of v.workspaces) {
    if (typeof raw !== 'object' || raw === null) continue;
    const w = raw as { id?: unknown; name?: unknown; root?: unknown; focusedLeafId?: unknown };
    let id = typeof w.id === 'string' && w.id !== '' ? w.id : newId();
    while (seenIds.has(id)) id = newId();
    seenIds.add(id);
    // 木が壊れていても、ワークスペースそのものは空で残す (タブが黙って消えるより分かりやすい)
    const root =
      w.root === null || w.root === undefined
        ? null
        : (sanitize({ version: 2, root: w.root }, { seenIds, seenSessions })?.root ?? null);
    const name = typeof w.name === 'string' && w.name.trim() !== '' ? w.name.trim() : '';
    const focusedLeafId =
      typeof w.focusedLeafId === 'string' && findLeaf(root, w.focusedLeafId) ? w.focusedLeafId : null;
    workspaces.push({ id, name, root, focusedLeafId });
  }
  if (workspaces.length === 0) return null;
  // 名前の無いものには、空いている番号を振る
  const doc: WorkspacesDoc = { version: 1, workspaces, activeId: workspaces[0].id, shown: v.shown === true };
  for (const ws of workspaces) {
    if (ws.name === '') ws.name = nextName(doc);
  }
  if (typeof v.activeId === 'string' && workspaces.some((w) => w.id === v.activeId)) doc.activeId = v.activeId;
  return doc;
}

/**
 * ワークスペースを保存していなかった頃のデータから、最初の文書を作る。
 *
 * その頃は「選択中の worktree が 1 つ」で、タイルの並びは worktree ごとに保存していた。
 * `open` (開いていた worktree。フォーカスのあったものを含む) を順に 1 つのワークスペースへ
 * 並べ、`focused` のタイルへフォーカスを置く。`subtreeOf` は、その worktree の保存済みの
 * タイル一式 (無ければ null = 新しいタイル 1 枚)。
 */
export function migrateLegacy(input: {
  open: TileOwner[];
  focused: TileOwner | null;
  subtreeOf: (owner: TileOwner) => TileNode | null;
}): WorkspacesDoc {
  let doc = emptyDoc();
  const seen = new Set<string>();
  for (const owner of input.open) {
    if (seen.has(owner.root)) continue;
    seen.add(owner.root);
    doc = openWorktree(doc, owner, input.subtreeOf(owner));
  }
  if (input.focused && seen.has(input.focused.root)) doc = openWorktree(doc, input.focused);
  return setShown(doc, input.focused !== null && seen.has(input.focused.root));
}
