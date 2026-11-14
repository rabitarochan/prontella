import type { ActiveRepo, ArchivedRepo, Repo, RepoGroup, RepoMeta, RepoMove } from './types';

/**
 * サイドバーのセクション分け (ピン留め / グループ / グループなし / アーカイブ) と、
 * 並び替え・グループ移動のための純関数群。DOM/store には一切触れない。
 *
 * 並びの持ち方 (server/repoGroups.ts と同じ前提):
 * - `repos` は全件の平坦な配列で、ピン留め → 通常 → アーカイブの順に安定分割されている
 * - グループ内の並びは別に持たない。平坦な配列の相対順をそのまま使う
 *   (= 「グループ G の 2 番目」は「G に属する通常 repo を配列順に並べた 2 番目」)
 * - したがって並び替えも所属の変更も「全 id の順列 (+ 1 件の move)」で表現できる
 */

/** `r.archived === true` を基準にする。キー欠落時に安全側 (= 非アーカイブ扱い) に倒すため。 */
export function isArchived(r: Repo): r is ArchivedRepo {
  return r.archived === true;
}

/**
 * `!isArchived(r)` として実装する。`r.archived === false` を基準にすると、サーバーが
 * `archived` キーを付け忘れたときに全件が非アクティブへ落ちてサイドバーが空になる
 * (D0)。キー欠落に耐える向きに書くこと。
 */
export function isActive(r: Repo): r is ActiveRepo {
  return !isArchived(r);
}

// ---- セクションキー ----------------------------------------------------------

/**
 * サイドバー上の「並び替えの単位」を表す文字列。`pinned` / `archived` / `ungrouped` /
 * `group:<グループ id>`。DOM の data 属性や折りたたみ状態のキーにもそのまま使う。
 */
export type SectionKey = string;

export const PINNED_SECTION: SectionKey = 'pinned';
export const ARCHIVED_SECTION: SectionKey = 'archived';
export const UNGROUPED_SECTION: SectionKey = 'ungrouped';
const GROUP_PREFIX = 'group:';

export function groupSectionKey(groupId: string): SectionKey {
  return GROUP_PREFIX + groupId;
}

/** `group:<id>` なら id、それ以外は null。 */
export function groupIdOfSection(key: SectionKey): string | null {
  return key.startsWith(GROUP_PREFIX) ? key.slice(GROUP_PREFIX.length) : null;
}

function idSet(groups: readonly RepoGroup[]): Set<string> {
  return new Set(groups.map((g) => g.id));
}

/**
 * 実在するグループを指しているときだけその id、それ以外 (null / 欠落 / 消えたグループ) は null。
 * サーバーは存在しない id を落として返すが、グループ一覧と repos は別リクエストなので
 * 一瞬ずれうる。ずれた間は「グループなし」に見せる (行方不明にしない)。
 */
function effectiveGroup(r: Repo, groupIds: ReadonlySet<string>): string | null {
  return typeof r.group === 'string' && groupIds.has(r.group) ? r.group : null;
}

function sectionKeyOf(r: Repo, groupIds: ReadonlySet<string>): SectionKey {
  if (isArchived(r)) return ARCHIVED_SECTION;
  if (r.pinned) return PINNED_SECTION;
  const group = effectiveGroup(r, groupIds);
  return group === null ? UNGROUPED_SECTION : groupSectionKey(group);
}

/** 配列順を保つ filter のみ (ソートしない)。 */
export function sectionize(repos: Repo[]): {
  pinned: ActiveRepo[];
  normal: ActiveRepo[];
  archived: ArchivedRepo[];
} {
  const pinned: ActiveRepo[] = [];
  const normal: ActiveRepo[] = [];
  const archived: ArchivedRepo[] = [];
  for (const r of repos) {
    if (isArchived(r)) archived.push(r);
    else if (r.pinned) pinned.push(r);
    else normal.push(r);
  }
  return { pinned, normal, archived };
}

export interface SidebarSections {
  pinned: ActiveRepo[];
  /** groups の配列順。メンバーが 0 件のグループも含む (空のグループも表示・ドロップ先になる)。 */
  groups: Array<{ group: RepoGroup; repos: ActiveRepo[] }>;
  ungrouped: ActiveRepo[];
  archived: ArchivedRepo[];
}

/**
 * サイドバーの表示単位に分ける。ピン留めとアーカイブはグループ横断 (所属は無視して 1 か所に
 * 集める)、通常の repo だけをグループごとに分ける。各セクション内は配列順のまま。
 */
export function buildSections(repos: Repo[], groups: readonly RepoGroup[]): SidebarSections {
  const { pinned, normal, archived } = sectionize(repos);
  const byGroup = new Map<string, ActiveRepo[]>(groups.map((g) => [g.id, []]));
  const ungrouped: ActiveRepo[] = [];
  for (const r of normal) {
    const bucket = typeof r.group === 'string' ? byGroup.get(r.group) : undefined;
    (bucket ?? ungrouped).push(r);
  }
  return {
    pinned,
    groups: groups.map((group) => ({ group, repos: byGroup.get(group.id) ?? [] })),
    ungrouped,
    archived,
  };
}

/**
 * ピン留め → 通常 → アーカイブの安定分割。サーバー (repoOrder.ts の sortBySection) と同じ規則で、
 * 楽観更新の結果をサーバーの確定結果と一致させるために使う。
 */
export function sortBySection(repos: Repo[]): Repo[] {
  const { pinned, normal, archived } = sectionize(repos);
  return [...pinned, ...normal, ...archived];
}

// ---- 並び替え (メニューの「上へ / 下へ移動」) --------------------------------

/**
 * dragged を target の直前/直後へ移動した新しい平坦な全 id 列を返す。
 * セクションを跨ぐ移動 / 自分自身への移動 / 未知の id は無効として null を返す。
 * セクションを跨ぐ移動 (グループ変更・ピン留め) は planRepoMove を使う。
 */
export function moveWithinSection(
  repos: Repo[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
  groups: readonly RepoGroup[] = [],
): string[] | null {
  if (draggedId === targetId) return null;
  const dragged = repos.find((r) => r.id === draggedId);
  const target = repos.find((r) => r.id === targetId);
  if (!dragged || !target) return null;
  const groupIds = idSet(groups);
  if (sectionKeyOf(dragged, groupIds) !== sectionKeyOf(target, groupIds)) return null;
  return insertAt(repos, draggedId, { id: targetId, position });
}

/**
 * 自セクション内で 1 つ前/後ろへ移動した新しい平坦な全 id 列を返す。
 * セクションの端なら null (右クリックメニューの「上へ移動」/「下へ移動」の disabled 判定にそのまま使える)。
 * セクション = ピン留め / 各グループ / グループなし / アーカイブ。
 */
export function moveByOffset(
  repos: Repo[],
  id: string,
  delta: -1 | 1,
  groups: readonly RepoGroup[] = [],
): string[] | null {
  const repo = repos.find((r) => r.id === id);
  if (!repo) return null;
  const groupIds = idSet(groups);
  const section = sectionKeyOf(repo, groupIds);
  const sectionIds = repos.filter((r) => sectionKeyOf(r, groupIds) === section).map((r) => r.id);
  const index = sectionIds.indexOf(id);
  const neighborIndex = index + delta;
  if (neighborIndex < 0 || neighborIndex >= sectionIds.length) return null;
  const neighborId = sectionIds[neighborIndex];
  return moveWithinSection(repos, id, neighborId, delta < 0 ? 'before' : 'after', groups);
}

/** id を抜いて anchor の直前/直後に挿し直した全 id 列。anchor が無ければ今の並びのまま。 */
function insertAt(
  repos: Repo[],
  id: string,
  anchor: { id: string; position: 'before' | 'after' } | null,
): string[] {
  const ids = repos.map((r) => r.id);
  if (!anchor) return ids;
  const rest = ids.filter((v) => v !== id);
  let index = rest.indexOf(anchor.id);
  if (index === -1) return ids;
  if (anchor.position === 'after') index += 1;
  rest.splice(index, 0, id);
  return rest;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// ---- ドラッグ & ドロップ ------------------------------------------------------

/** repo をドラッグしているときの落とし先。 */
export type RepoDropTarget =
  /** 別の repo カードの直前 / 直後。そのカードのセクションへ入る */
  | { kind: 'repo'; id: string; position: 'before' | 'after' }
  /** セクションの見出し、または空のグループ。そのセクションの先頭へ入る */
  | { kind: 'section'; section: SectionKey };

export interface RepoMovePlan {
  /** 移動後の全 id の平坦な並び (PUT /api/repos/order の order) */
  order: string[];
  /** 所属グループ / ピン留めが変わるときだけ付く (同じ PUT の move) */
  move?: RepoMove;
  /** true = 落としても何も変わらない (自分自身の上や今いる位置)。受けはするが何もしない */
  noop: boolean;
}

/**
 * repo を target へ落としたときの結果を決める。**落とせない組み合わせは null**
 * (呼び出し側は preventDefault せず、ブラウザーに「ドロップ不可」を出させる)。
 *
 * 落とせないのは 2 種類だけ:
 * - 未知の id / 存在しないセクション
 * - アーカイブの境界を跨ぐ移動 (アーカイブ ⇄ それ以外)。アーカイブ解除は git データの
 *   再取得を伴うのでドラッグでは行わない (メニューの「アーカイブを解除」を使う)
 *
 * それ以外はすべて落とせる。落とした先のセクションが今と違えば move が付く:
 * - ピン留め欄へ → pinned: true (所属グループは変えない。解除したら元のグループへ戻る)
 * - グループ / グループなしへ → その所属に変える。ピン留め中なら pinned: false も付く
 */
export function planRepoMove(
  repos: Repo[],
  groups: readonly RepoGroup[],
  draggedId: string,
  target: RepoDropTarget,
): RepoMovePlan | null {
  const dragged = repos.find((r) => r.id === draggedId);
  if (!dragged) return null;
  const groupIds = idSet(groups);

  let section: SectionKey;
  let anchor: { id: string; position: 'before' | 'after' } | null;
  if (target.kind === 'repo') {
    const targetRepo = repos.find((r) => r.id === target.id);
    if (!targetRepo) return null;
    if (targetRepo.id === draggedId) return { order: repos.map((r) => r.id), noop: true };
    section = sectionKeyOf(targetRepo, groupIds);
    anchor = { id: targetRepo.id, position: target.position };
  } else {
    section = target.section;
    const groupId = groupIdOfSection(section);
    const known =
      section === PINNED_SECTION ||
      section === ARCHIVED_SECTION ||
      section === UNGROUPED_SECTION ||
      (groupId !== null && groupIds.has(groupId));
    if (!known) return null;
    // 見出しへ落とす = そのセクションの先頭へ。自分以外の先頭メンバーの直前に入れる。
    // メンバーがいなければ位置は指定しない (所属が変わるだけで並びは今のまま)。
    const first = repos.find((r) => r.id !== draggedId && sectionKeyOf(r, groupIds) === section);
    anchor = first ? { id: first.id, position: 'before' } : null;
  }

  if (isArchived(dragged) !== (section === ARCHIVED_SECTION)) return null;

  const order = insertAt(repos, draggedId, anchor);
  let move: RepoMove | undefined;
  if (isActive(dragged)) {
    const next: RepoMove = { id: draggedId };
    const wantPinned = section === PINNED_SECTION;
    if (dragged.pinned !== wantPinned) next.pinned = wantPinned;
    if (!wantPinned) {
      const wantGroup = groupIdOfSection(section);
      if (effectiveGroup(dragged, groupIds) !== wantGroup) next.group = wantGroup;
    }
    if (next.pinned !== undefined || next.group !== undefined) move = next;
  }

  // 「何も変わらない」は平坦な並びではなく**見た目**で比べる。平坦な配列では別グループの
  // repo が間に挟まるので、並びが変わってもグループごとに見れば同じ、ということが起きる
  // (例: [a1, b1, a2] で a1 を a2 の直前へ → [b1, a1, a2]。どちらのグループも元のまま)。
  const noop =
    layoutSignature(applyRepoMoveLocally(repos, order, move), groups) === layoutSignature(repos, groups);
  return move ? { order, move, noop } : { order, noop };
}

/** サイドバーに描かれる形 (セクションごとの id の並び) を比較用の文字列にする。 */
function layoutSignature(repos: Repo[], groups: readonly RepoGroup[]): string {
  const ids = (list: Repo[]) => list.map((r) => r.id);
  const s = buildSections(repos, groups);
  return JSON.stringify([ids(s.pinned), s.groups.map((g) => ids(g.repos)), ids(s.ungrouped), ids(s.archived)]);
}

/**
 * メニューの「グループへ移動」/「グループから外す」。移動先グループの**末尾**に入れる。
 * 変わらない (既にそこにいる) / 未知の id / アーカイブ済み / 存在しないグループは null。
 * ピン留め中は所属だけ変え、ピン留め欄の中の並びは動かさない。
 */
export function planGroupChange(
  repos: Repo[],
  groups: readonly RepoGroup[],
  id: string,
  groupId: string | null,
): { order: string[]; move: RepoMove } | null {
  const repo = repos.find((r) => r.id === id);
  if (!repo || isArchived(repo)) return null;
  const groupIds = idSet(groups);
  if (groupId !== null && !groupIds.has(groupId)) return null;
  if (effectiveGroup(repo, groupIds) === groupId) return null;
  const ids = repos.map((r) => r.id);
  // 平坦な並びの末尾へ回すと、安定分割のあと通常 repo の末尾 = どのグループでも最後になる。
  const order = repo.pinned ? ids : [...ids.filter((v) => v !== id), id];
  return { order, move: { id, group: groupId } };
}

/**
 * グループ見出しをドラッグして並べ替える。未知の id は null。自分自身 / 今と同じ並びは noop。
 */
export function planGroupMove(
  groups: readonly RepoGroup[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): { order: string[]; noop: boolean } | null {
  const ids = groups.map((g) => g.id);
  if (!ids.includes(draggedId) || !ids.includes(targetId)) return null;
  if (draggedId === targetId) return { order: ids, noop: true };
  const rest = ids.filter((v) => v !== draggedId);
  let index = rest.indexOf(targetId);
  if (position === 'after') index += 1;
  rest.splice(index, 0, draggedId);
  return { order: rest, noop: sameOrder(rest, ids) };
}

/** グループを 1 つ上/下へ。端なら null (メニューの disabled 判定にそのまま使える)。 */
export function moveGroupByOffset(
  groups: readonly RepoGroup[],
  id: string,
  delta: -1 | 1,
): string[] | null {
  const index = groups.findIndex((g) => g.id === id);
  const neighbor = groups[index + delta];
  if (index === -1 || !neighbor) return null;
  const plan = planGroupMove(groups, id, neighbor.id, delta < 0 ? 'before' : 'after');
  return plan && !plan.noop ? plan.order : null;
}

export interface DropRect {
  top: number;
  bottom: number;
}

/**
 * ポインターの y に対する落とし先の矩形を選ぶ。y を含む矩形があればそれ、無ければ
 * **縦方向に最も近い矩形**。position は選んだ矩形の中点より上か下か。
 *
 * 「含む矩形だけ」を落とし先にすると、カードとカードの隙間・見出しとの余白・一覧の末尾の
 * 空きがすべて「落とせない場所」になる (旧実装で並び替えが効かなかった原因)。最近傍へ
 * 寄せれば、候補が 1 つでもある限り一覧のどこで離しても必ずどこかに落ちる。
 *
 * 高さ 0 の矩形 (display:none の中など) は候補にしない。候補が無ければ null。
 */
export function nearestRect(
  rects: readonly DropRect[],
  y: number,
): { index: number; position: 'before' | 'after' } | null {
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < rects.length; i++) {
    const { top, bottom } = rects[i];
    if (!(bottom > top)) continue;
    const distance = y < top ? top - y : y > bottom ? y - bottom : 0;
    if (distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  }
  if (best === -1) return null;
  const { top, bottom } = rects[best];
  return { index: best, position: y < (top + bottom) / 2 ? 'before' : 'after' };
}

// ---- 楽観更新 / サーバー応答の適用 -------------------------------------------

/**
 * 楽観更新用: move (所属グループ / ピン留め) を反映し、order (id の完全な平坦列) に沿って
 * 並べ替え、最後にサーバーと同じ安定分割をかける。order に無い id は防御的に元の相対順で
 * 末尾に残す (通常は起こらない — plan* は repos と同じ id 集合の順列を返す)。
 * アーカイブ済みに対する pinned は無視する (サーバーは 400 を返す組み合わせ)。
 */
export function applyRepoMoveLocally(repos: Repo[], order: string[], move?: RepoMove): Repo[] {
  const moved = move
    ? repos.map((r): Repo => {
        if (r.id !== move.id) return r;
        const group = move.group !== undefined ? move.group : r.group;
        if (isArchived(r)) return { ...r, group };
        return { ...r, pinned: move.pinned ?? r.pinned, group };
      })
    : repos;
  const byId = new Map(moved.map((r) => [r.id, r] as const));
  const seen = new Set<string>();
  const result: Repo[] = [];
  for (const id of order) {
    const repo = byId.get(id);
    if (!repo || seen.has(id)) continue;
    seen.add(id);
    result.push(repo);
  }
  for (const repo of moved) {
    if (!seen.has(repo.id)) result.push(repo);
  }
  return sortBySection(result);
}

/**
 * 並び・所属を変える API のレスポンス (`RepoMeta[]`、確定順) をローカルの `repos` に適用する。
 * meta の順序に並べ替え、フラグと所属グループを反映する。
 * - ローカルに無い meta id は無視する
 * - meta に無いローカルの repo は結果から除去する
 * - meta に group が無い (古いサーバー) ときはローカルの所属を保つ
 * - アクティブ → アーカイブはローカルで変換できる (`knownWorktreePaths: []` にする)
 * - アーカイブ → アクティブは git 由来データ (worktrees/gitMode/error) を捏造できないため、
 *   その repo を結果に含めず `needsRefresh: true` を返す (呼び出し側が `refresh()` する)。
 *   ピン状態だけの変化は `needsRefresh: false`
 */
export function applyRepoMeta(repos: Repo[], meta: RepoMeta[]): { repos: Repo[]; needsRefresh: boolean } {
  const byId = new Map(repos.map((r) => [r.id, r]));
  let needsRefresh = false;
  const result: Repo[] = [];
  for (const m of meta) {
    const current = byId.get(m.id);
    if (!current) continue; // ローカルに無い meta id は無視
    const group = m.group !== undefined ? m.group : current.group;
    // 元から group キーを持たない repo に `group: undefined` を生やさない (形を変えない)。
    const groupPatch = group !== undefined ? { group } : {};
    if (m.archived) {
      if (isArchived(current)) {
        result.push(group === current.group ? current : { ...current, ...groupPatch });
      } else {
        result.push({
          id: current.id,
          path: current.path,
          name: current.name,
          pinned: false,
          archived: true,
          ...groupPatch,
          knownWorktreePaths: [],
        });
      }
    } else if (isActive(current)) {
      result.push({ ...current, pinned: m.pinned, ...groupPatch });
    } else {
      // アーカイブ → アクティブ。worktrees/gitMode/error は git を実行しないと得られない。
      needsRefresh = true;
    }
  }
  return { repos: result, needsRefresh };
}
