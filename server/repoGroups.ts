/**
 * リポジトリーのグループ (サイドバーで Work / Private / OSS のようにまとめる単位) の純関数群。
 * repoOrder.ts と同じく I/O には一切触れない — server/config.ts の load→変更→save の中で呼ばれる。
 *
 * データの持ち方:
 * - グループ定義は config.json トップレベルの `groups: [{ id, name }]`。**配列順 = 表示順**
 * - 所属は repo 側の `group: <グループ id>`。キーが無い / 存在しない id は「グループなし」
 * - グループ内の並びは別に保存しない。`repos` 配列の相対順をそのまま使う
 *   (= 並び替えは既存の PUT /api/repos/order の order だけで表現できる)
 * - ピン留め / アーカイブ中も `group` は保持する (解除したら元のグループへ戻る)
 *
 * 依存方向は config.ts → repoGroups.ts → repoOrder.ts の一方向 (型だけ config.ts から import)。
 */

import type { RepoConfig, RepoGroupConfig } from './config.js';
import { reconcileById, reconcileOrder } from './repoOrder.js';

export const GROUP_NAME_MAX = 60;
export const GROUP_LIMIT = 200;

type Fail = { ok: false; error: string };
type GroupsResult = { ok: true; groups: RepoGroupConfig[] } | Fail;

const fail = (error: string): Fail => ({ ok: false, error });

/**
 * 未知形状の入力から RepoGroupConfig[] を復元する。normalizeRepoConfig と同じく修復優先。
 * - id が非空文字列でないエントリーは落とす (id を作り直しても repo 側の参照と繋がらない)
 * - name が使えないときは id で補う (手で壊したときだけ起きる。グループごと消すよりまし)
 * - id 重複は最初の 1 つを採用
 * - 未知キーは spread で保持する
 */
export function normalizeGroups(raw: unknown): RepoGroupConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: RepoGroupConfig[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || rec.id === '') continue;
    if (seen.has(rec.id)) continue;
    seen.add(rec.id);
    const trimmed = typeof rec.name === 'string' ? rec.name.trim() : '';
    result.push({ ...rec, id: rec.id, name: trimmed ? trimmed.slice(0, GROUP_NAME_MAX) : rec.id });
  }
  return result;
}

/** 存在しないグループを指す `group` を落とす (= グループなしへ倒す)。該当が無ければ同じ参照を返す。 */
export function dropDanglingGroups(repos: RepoConfig[], groups: RepoGroupConfig[]): RepoConfig[] {
  const ids = new Set(groups.map((g) => g.id));
  let changed = false;
  const result = repos.map((repo) => {
    if (repo.group === undefined || ids.has(repo.group)) return repo;
    changed = true;
    const { group: _group, ...rest } = repo;
    return rest as RepoConfig;
  });
  return changed ? result : repos;
}

/**
 * グループ名の検証。`typeof` を先に見る (配列 body `["a"]` が `String()` で `"a"` に化けて
 * 素通りするのを防ぐ — pj-git-route の定石)。同名は紛らわしいだけなので弾く。
 */
export function checkGroupName(
  raw: unknown,
  groups: RepoGroupConfig[],
  exceptId?: string,
): { ok: true; name: string } | Fail {
  if (typeof raw !== 'string') return fail('グループ名は文字列である必要があります');
  const name = raw.trim();
  if (!name) return fail('グループ名を入力してください');
  if (name.length > GROUP_NAME_MAX) return fail(`グループ名が長すぎます(上限 ${GROUP_NAME_MAX} 文字)`);
  if (/[\u0000-\u001f\u007f]/.test(name)) return fail('グループ名に制御文字は使えません');
  if (groups.some((g) => g.id !== exceptId && g.name === name)) {
    return fail(`同じ名前のグループが既にあります: ${name}`);
  }
  return { ok: true, name };
}

/** 末尾に追加する。id は呼び出し側 (config.ts) が生成して渡す (ここを純関数に保つため)。 */
export function addGroup(groups: RepoGroupConfig[], rawName: unknown, id: string): GroupsResult {
  if (groups.length >= GROUP_LIMIT) return fail(`グループが多すぎます(上限 ${GROUP_LIMIT} 個)`);
  const checked = checkGroupName(rawName, groups);
  if (!checked.ok) return checked;
  return { ok: true, groups: [...groups, { id, name: checked.name }] };
}

export function renameGroup(groups: RepoGroupConfig[], id: string, rawName: unknown): GroupsResult {
  const idx = groups.findIndex((g) => g.id === id);
  if (idx === -1) return fail(`不明なグループです: ${JSON.stringify(id)}`);
  const checked = checkGroupName(rawName, groups, id);
  if (!checked.ok) return checked;
  const result = groups.slice();
  result[idx] = { ...groups[idx], name: checked.name };
  return { ok: true, groups: result };
}

/**
 * グループを消し、所属していた repo を「グループなし」へ戻す。repo は 1 件も失われず、
 * 並び順も変えない (group キーを落とすだけ)。
 */
export function removeGroup(
  repos: RepoConfig[],
  groups: RepoGroupConfig[],
  id: string,
): { ok: true; repos: RepoConfig[]; groups: RepoGroupConfig[] } | Fail {
  if (!groups.some((g) => g.id === id)) return fail(`不明なグループです: ${JSON.stringify(id)}`);
  const remaining = groups.filter((g) => g.id !== id);
  return { ok: true, repos: dropDanglingGroups(repos, remaining), groups: remaining };
}

/** PUT /api/repo-groups/order の突合。規則は repoOrder.ts の reconcileOrder と同じ。 */
export function reconcileGroupOrder(groups: RepoGroupConfig[], requested: unknown): GroupsResult {
  const result = reconcileById(groups, requested);
  if (!result.ok) return result;
  return { ok: true, groups: result.items };
}

/**
 * PUT /api/repos/order の本体。`move` があれば 1 件の repo の所属グループ / ピン留めを
 * 書き換えてから、`order` で並べ直す。**1 リクエストで両方やる**のは、DnD で別のグループへ
 * 落とす操作が「所属の変更 + 位置の指定」を同時に含むため (2 リクエストに分けると、片方だけ
 * 成功した中途半端な状態が保存されうる)。
 *
 * - `move.group`: undefined = 変更なし / null = グループなしへ / 文字列 = 既存グループの id
 * - `move.pinned`: undefined = 変更なし / boolean。アーカイブ済みには指定できない
 *   (ピン留めとアーカイブは相互排他で、アーカイブ解除は git データの再取得を伴う別経路)
 * - 検証に 1 つでも落ちたら何も変えない (order だけ適用する、ということはしない)
 */
export function applyRepoMove(
  repos: RepoConfig[],
  groups: RepoGroupConfig[],
  order: unknown,
  move: unknown,
): { ok: true; repos: RepoConfig[] } | Fail {
  let next = repos;
  if (move !== undefined) {
    if (move === null || typeof move !== 'object' || Array.isArray(move)) {
      return fail('move はオブジェクトである必要があります');
    }
    const { id, group, pinned } = move as Record<string, unknown>;
    if (typeof id !== 'string') return fail('move.id は文字列である必要があります');
    const idx = repos.findIndex((r) => r.id === id);
    if (idx === -1) return fail(`不明な id です: ${JSON.stringify(id)}`);
    if (group !== undefined && group !== null && typeof group !== 'string') {
      return fail('move.group は文字列または null である必要があります');
    }
    if (typeof group === 'string' && !groups.some((g) => g.id === group)) {
      return fail(`不明なグループです: ${JSON.stringify(group)}`);
    }
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return fail('move.pinned は boolean である必要があります');
    }

    const updated: RepoConfig = { ...repos[idx] };
    if (pinned !== undefined) {
      if (updated.archived === true) {
        return fail('アーカイブ済みのリポジトリーのピン留めは変更できません');
      }
      if (pinned) updated.pinned = true;
      else delete updated.pinned;
    }
    if (group !== undefined) {
      if (group === null) delete updated.group;
      else updated.group = group;
    }
    next = repos.slice();
    next[idx] = updated;
  }
  return reconcileOrder(next, order);
}
