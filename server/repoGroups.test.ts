import { describe, expect, it } from 'vitest';
import {
  applyRepoMoveLocally,
  buildSections,
  planGroupChange,
  planRepoMove,
  type RepoDropTarget,
} from '../client/src/repoSections';
import type { Repo } from '../client/src/types';
import type { RepoConfig, RepoGroupConfig } from './config.js';
import {
  GROUP_LIMIT,
  GROUP_NAME_MAX,
  addGroup,
  applyRepoMove,
  checkGroupName,
  dropDanglingGroups,
  normalizeGroups,
  reconcileGroupOrder,
  removeGroup,
  renameGroup,
} from './repoGroups.js';

function repo(id: string, overrides: Partial<RepoConfig> = {}): RepoConfig {
  return { id, path: `/repos/${id}`, name: id, ...overrides };
}

const GROUPS: RepoGroupConfig[] = [
  { id: 'g1', name: 'Work' },
  { id: 'g2', name: 'Private' },
  { id: 'g3', name: 'OSS' }, // 空のグループ
];

// ピン留め → 通常 → アーカイブに分割済みの並び (sortBySection の不変条件を満たす形)。
// 通常の中はわざとグループを混在させる (グループ内の並び = 平坦な配列の相対順、を試すため)。
function makeRepos(): RepoConfig[] {
  return [
    repo('p1', { pinned: true, group: 'g1' }),
    repo('p2', { pinned: true }),
    repo('a1', { group: 'g1' }),
    repo('b1', { group: 'g2' }),
    repo('a2', { group: 'g1' }),
    repo('u1'),
    repo('b2', { group: 'g2' }),
    repo('u2'),
    repo('x1', { archived: true, group: 'g1' }),
    repo('x2', { archived: true }),
  ];
}

describe('normalizeGroups', () => {
  it('正しい形はそのまま通し、未知キーも保持する', () => {
    expect(normalizeGroups([{ id: 'g1', name: 'Work', color: 'red' }])).toEqual([
      { id: 'g1', name: 'Work', color: 'red' },
    ]);
  });

  it('非配列は空配列', () => {
    for (const bad of [null, undefined, {}, 'groups', 42]) {
      expect(normalizeGroups(bad)).toEqual([]);
    }
  });

  it('id が使えないエントリーだけを落とす (id を作り直しても repo 側の参照と繋がらない)', () => {
    const result = normalizeGroups([
      null,
      'str',
      ['nested'],
      { name: 'no-id' },
      { id: '', name: 'empty-id' },
      { id: 7, name: 'numeric-id' },
      { id: 'ok', name: 'OK' },
    ]);
    expect(result).toEqual([{ id: 'ok', name: 'OK' }]);
  });

  it('name が使えないときはグループごと消さず id で補う', () => {
    expect(normalizeGroups([{ id: 'g1' }, { id: 'g2', name: '   ' }, { id: 'g3', name: 5 }])).toEqual([
      { id: 'g1', name: 'g1' },
      { id: 'g2', name: 'g2' },
      { id: 'g3', name: 'g3' },
    ]);
  });

  it('name の前後の空白を落とし、長すぎる名前は上限で切る', () => {
    const [trimmed, long] = normalizeGroups([
      { id: 'g1', name: '  Work  ' },
      { id: 'g2', name: 'x'.repeat(GROUP_NAME_MAX + 20) },
    ]);
    expect(trimmed.name).toBe('Work');
    expect(long.name).toHaveLength(GROUP_NAME_MAX);
  });

  it('id の重複は最初の 1 つを採用する', () => {
    expect(normalizeGroups([{ id: 'g1', name: 'First' }, { id: 'g1', name: 'Second' }])).toEqual([
      { id: 'g1', name: 'First' },
    ]);
  });
});

describe('dropDanglingGroups', () => {
  it('存在しないグループを指す repo だけ group キーを落とす (repo 自体は失わない)', () => {
    const repos = [repo('a', { group: 'g1' }), repo('b', { group: 'gone' }), repo('c')];
    const result = dropDanglingGroups(repos, GROUPS);
    expect(result.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(result[0].group).toBe('g1');
    expect(result[1]).not.toHaveProperty('group');
    expect(result[2]).not.toHaveProperty('group');
  });

  it('該当が無ければ同じ参照を返す (無駄な書き換えをしない)', () => {
    const repos = [repo('a', { group: 'g1' }), repo('c')];
    expect(dropDanglingGroups(repos, GROUPS)).toBe(repos);
  });

  it('他のキー (pinned / archived / 未知キー) には触れない', () => {
    const repos = [repo('a', { group: 'gone', pinned: true, futureFlag: 'kept' })];
    expect(dropDanglingGroups(repos, GROUPS)[0]).toEqual({
      id: 'a',
      path: '/repos/a',
      name: 'a',
      pinned: true,
      futureFlag: 'kept',
    });
  });
});

describe('checkGroupName', () => {
  it('前後の空白を落として受理する', () => {
    expect(checkGroupName('  Side projects ', GROUPS)).toEqual({ ok: true, name: 'Side projects' });
  });

  it('日本語・絵文字の名前を受理する', () => {
    expect(checkGroupName('仕事 🏢', GROUPS)).toEqual({ ok: true, name: '仕事 🏢' });
  });

  // String(x) で検証すると ["Work2"] が "Work2" に化けて通ってしまう (pj-git-route の定石)。
  it('文字列以外はすべて弾く (配列・オブジェクト・数値・null・undefined)', () => {
    for (const bad of [['Work2'], { name: 'x' }, 42, true, null, undefined]) {
      expect(checkGroupName(bad, GROUPS).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('空・空白のみ・長すぎる名前・制御文字を弾く', () => {
    for (const bad of ['', '   ', '\t', 'x'.repeat(GROUP_NAME_MAX + 1), 'a\nb', 'a\u0000b', 'a\u007fb']) {
      expect(checkGroupName(bad, GROUPS).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(checkGroupName('x'.repeat(GROUP_NAME_MAX), GROUPS).ok).toBe(true);
  });

  it('同名は弾くが、自分自身 (改名で同じ名前を送ったとき) は弾かない', () => {
    expect(checkGroupName('Work', GROUPS).ok).toBe(false);
    expect(checkGroupName(' Work ', GROUPS).ok).toBe(false); // trim 後に比較する
    expect(checkGroupName('Work', GROUPS, 'g1').ok).toBe(true);
    expect(checkGroupName('Work', GROUPS, 'g2').ok).toBe(false);
    expect(checkGroupName('work', GROUPS).ok).toBe(true); // 大文字小文字は区別する
  });
});

describe('addGroup / renameGroup / removeGroup', () => {
  it('addGroup は末尾に足し、入力の配列を書き換えない', () => {
    const before = GROUPS.slice();
    const result = addGroup(GROUPS, ' Docs ', 'g4');
    expect(result).toEqual({ ok: true, groups: [...GROUPS, { id: 'g4', name: 'Docs' }] });
    expect(GROUPS).toEqual(before);
  });

  it('addGroup は上限を超えると弾く', () => {
    const full = Array.from({ length: GROUP_LIMIT }, (_, i) => ({ id: `g${i}`, name: `G${i}` }));
    expect(addGroup(full, 'One more', 'new').ok).toBe(false);
    expect(addGroup(full.slice(1), 'One more', 'new').ok).toBe(true);
  });

  it('renameGroup は名前だけ変え、順序と未知キーを保つ', () => {
    const groups = [{ id: 'g1', name: 'Work', color: 'red' }, { id: 'g2', name: 'Private' }];
    expect(renameGroup(groups, 'g1', 'Job')).toEqual({
      ok: true,
      groups: [{ id: 'g1', name: 'Job', color: 'red' }, { id: 'g2', name: 'Private' }],
    });
  });

  it('renameGroup は未知の id と同名を弾く', () => {
    expect(renameGroup(GROUPS, 'nope', 'X').ok).toBe(false);
    expect(renameGroup(GROUPS, 'g1', 'Private').ok).toBe(false);
  });

  it('removeGroup は所属 repo を「グループなし」へ戻し、repo も並びも失わない', () => {
    const repos = makeRepos();
    const result = removeGroup(repos, GROUPS, 'g1');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.groups.map((g) => g.id)).toEqual(['g2', 'g3']);
    expect(result.repos.map((r) => r.id)).toEqual(repos.map((r) => r.id));
    // g1 にいた 4 件 (ピン留め・通常・アーカイブを問わず) から group が落ちる
    for (const id of ['p1', 'a1', 'a2', 'x1']) {
      expect(result.repos.find((r) => r.id === id), id).not.toHaveProperty('group');
    }
    // 他のグループの所属と、ピン留め / アーカイブのフラグはそのまま
    expect(result.repos.find((r) => r.id === 'b1')?.group).toBe('g2');
    expect(result.repos.find((r) => r.id === 'p1')?.pinned).toBe(true);
    expect(result.repos.find((r) => r.id === 'x1')?.archived).toBe(true);
  });

  it('removeGroup は未知の id を弾く', () => {
    expect(removeGroup(makeRepos(), GROUPS, 'nope').ok).toBe(false);
  });
});

describe('reconcileGroupOrder', () => {
  it('要求どおりに並べ替える', () => {
    const result = reconcileGroupOrder(GROUPS, ['g3', 'g1', 'g2']);
    expect(result.ok && result.groups.map((g) => g.id)).toEqual(['g3', 'g1', 'g2']);
  });

  it('未知の id は落とし、欠けた id は末尾に残し、重複は最初を採る (グループを 1 つも失わない)', () => {
    const result = reconcileGroupOrder(GROUPS, ['g2', 'ghost', 'g2', '__proto__']);
    expect(result.ok && result.groups.map((g) => g.id)).toEqual(['g2', 'g1', 'g3']);
  });

  it('配列でない / 文字列以外を含む要求は弾く', () => {
    expect(reconcileGroupOrder(GROUPS, 'g1').ok).toBe(false);
    expect(reconcileGroupOrder(GROUPS, { order: ['g1'] }).ok).toBe(false);
    expect(reconcileGroupOrder(GROUPS, ['g1', 2]).ok).toBe(false);
  });
});

describe('applyRepoMove', () => {
  const ids = (repos: RepoConfig[]) => repos.map((r) => r.id);

  it('move が無ければ並び替えだけ (従来の PUT /api/repos/order と同じ)', () => {
    const repos = makeRepos();
    const order = ['p2', 'p1', 'a1', 'b1', 'a2', 'u1', 'b2', 'u2', 'x1', 'x2'];
    const result = applyRepoMove(repos, GROUPS, order, undefined);
    expect(result.ok && ids(result.repos)).toEqual(order);
    expect(result.ok && result.repos.find((r) => r.id === 'a1')).toEqual(repos[2]);
  });

  it('group を付け替える / null で外す', () => {
    const repos = makeRepos();
    const moved = applyRepoMove(repos, GROUPS, ids(repos), { id: 'u1', group: 'g3' });
    expect(moved.ok && moved.repos.find((r) => r.id === 'u1')?.group).toBe('g3');
    const cleared = applyRepoMove(repos, GROUPS, ids(repos), { id: 'a1', group: null });
    expect(cleared.ok && cleared.repos.find((r) => r.id === 'a1')).not.toHaveProperty('group');
  });

  it('ピン留めすると所属グループを保ったままピン群へ移り、order で指定した位置に入る', () => {
    const repos = makeRepos();
    // a2 を p1 の直後へ
    const order = ['p1', 'a2', 'p2', 'a1', 'b1', 'u1', 'b2', 'u2', 'x1', 'x2'];
    const result = applyRepoMove(repos, GROUPS, order, { id: 'a2', pinned: true });
    expect(result.ok && ids(result.repos)).toEqual(order);
    const a2 = result.ok ? result.repos.find((r) => r.id === 'a2') : undefined;
    expect(a2?.pinned).toBe(true);
    expect(a2?.group).toBe('g1');
  });

  it('ピン留めを外すと pinned キーごと消える (config.json の「false は書かない」流儀)', () => {
    const repos = makeRepos();
    const result = applyRepoMove(repos, GROUPS, ids(repos), { id: 'p1', pinned: false, group: 'g2' });
    const p1 = result.ok ? result.repos.find((r) => r.id === 'p1') : undefined;
    expect(p1).not.toHaveProperty('pinned');
    expect(p1?.group).toBe('g2');
    // 安定分割でピン群から通常群の先頭へ移る
    expect(result.ok && ids(result.repos)).toEqual(['p2', 'p1', 'a1', 'b1', 'a2', 'u1', 'b2', 'u2', 'x1', 'x2']);
  });

  it('アーカイブ済みは所属だけ変えられ、ピン留めは変えられない', () => {
    const repos = makeRepos();
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: 'x2', group: 'g2' }).ok).toBe(true);
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: 'x2', pinned: true }).ok).toBe(false);
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: 'x2', pinned: false }).ok).toBe(false);
  });

  // 検証に落ちたら order も適用しない (片方だけ反映された状態を作らない)。
  it('不正な move はすべて弾く', () => {
    const repos = makeRepos();
    const bad: unknown[] = [
      null,
      'a1',
      ['a1'],
      42,
      {},
      { id: ['a1'], group: 'g1' },
      { id: 'ghost', group: 'g1' },
      { id: 'a1', group: 'ghost' },
      { id: 'a1', group: ['g1'] },
      { id: 'a1', group: 1 },
      { id: 'a1', group: '' },
      { id: 'a1', pinned: 'true' },
      { id: 'a1', pinned: 1 },
      { id: 'a1', pinned: null },
    ];
    for (const move of bad) {
      expect(applyRepoMove(repos, GROUPS, ids(repos), move).ok, JSON.stringify(move)).toBe(false);
    }
  });

  it('__proto__ などを id / group に使っても汚染されない', () => {
    const repos = makeRepos();
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: '__proto__', group: 'g1' }).ok).toBe(false);
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: 'a1', group: '__proto__' }).ok).toBe(false);
    expect(applyRepoMove(repos, GROUPS, ids(repos), { id: 'a1', group: 'constructor' }).ok).toBe(false);
    expect(({} as Record<string, unknown>).group).toBeUndefined();
  });

  it('不正な order は move が正しくても弾き、入力を書き換えない', () => {
    const repos = makeRepos();
    const snapshot = JSON.stringify(repos);
    expect(applyRepoMove(repos, GROUPS, 'nope', { id: 'a1', group: 'g2' }).ok).toBe(false);
    expect(applyRepoMove(repos, GROUPS, [1, 2], { id: 'a1', group: 'g2' }).ok).toBe(false);
    expect(JSON.stringify(repos)).toBe(snapshot);
  });
});

// ---- クライアントの楽観更新 と サーバーの確定結果 の一致 -----------------------
//
// クライアントは落とした瞬間に applyRepoMoveLocally で画面を先に書き換え、後からサーバーの
// 応答 (applyRepoMove の結果) で上書きする。両者が食い違うと「落とした位置から別の位置へ
// 飛ぶ」という形で見えるが、どちらの関数も単体では正しく見えるので、突き合わせないと捕まらない。
// 全てのドラッグ元 × 全ての落とし先 (260 通り) で、最終的なサイドバーの形が一致することを固定する。
describe('クライアントの計画をサーバーへ通した結果が、楽観更新と一致する', () => {
  function toClient(repos: RepoConfig[]): Repo[] {
    return repos.map((r): Repo =>
      r.archived === true
        ? {
            id: r.id, path: r.path, name: r.name, pinned: false, archived: true,
            group: r.group ?? null, knownWorktreePaths: [],
          }
        : {
            id: r.id, path: r.path, name: r.name, pinned: r.pinned === true, archived: false,
            group: r.group ?? null, gitMode: 'root', worktrees: [], error: null,
          },
    );
  }

  /** サイドバーに描かれる形 (セクションごとの id の並び) */
  function layout(repos: Repo[]) {
    const s = buildSections(repos, GROUPS);
    return {
      pinned: s.pinned.map((r) => r.id),
      groups: s.groups.map((g) => [g.group.id, g.repos.map((r) => r.id)]),
      ungrouped: s.ungrouped.map((r) => r.id),
      archived: s.archived.map((r) => r.id),
    };
  }

  const server = makeRepos();
  const client = toClient(server);
  const targets: RepoDropTarget[] = [
    ...server.flatMap((r): RepoDropTarget[] => [
      { kind: 'repo', id: r.id, position: 'before' },
      { kind: 'repo', id: r.id, position: 'after' },
    ]),
    ...['pinned', 'group:g1', 'group:g2', 'group:g3', 'ungrouped', 'archived'].map(
      (section): RepoDropTarget => ({ kind: 'section', section }),
    ),
  ];

  it('ドラッグ & ドロップ (planRepoMove) の全組み合わせ', () => {
    let accepted = 0;
    for (const dragged of server) {
      for (const target of targets) {
        const plan = planRepoMove(client, GROUPS, dragged.id, target);
        if (!plan) continue;
        accepted += 1;
        const label = `${dragged.id} → ${JSON.stringify(target)}`;
        const confirmed = applyRepoMove(server, GROUPS, plan.order, plan.move);
        expect(confirmed.ok, label).toBe(true);
        if (!confirmed.ok) continue;
        const optimistic = applyRepoMoveLocally(client, plan.order, plan.move);
        expect(layout(optimistic), label).toEqual(layout(toClient(confirmed.repos)));
        // repo を 1 件も失わない / 増やさない
        expect(confirmed.repos.map((r) => r.id).sort(), label).toEqual(server.map((r) => r.id).sort());
      }
    }
    // 落とせる組み合わせが実際に数えられていること (全部 null で素通りしていないこと)。
    // アクティブ 8 件 × (アクティブな repo 16 + アーカイブ以外の見出し 5) = 168
    // アーカイブ 2 件 × (アーカイブの repo 4 + アーカイブの見出し 1) = 10
    expect(accepted).toBe(178);
  });

  it('メニューの「グループへ移動」(planGroupChange) の全組み合わせ', () => {
    let accepted = 0;
    for (const dragged of server) {
      for (const groupId of ['g1', 'g2', 'g3', null]) {
        const plan = planGroupChange(client, GROUPS, dragged.id, groupId);
        if (!plan) continue;
        accepted += 1;
        const label = `${dragged.id} → ${groupId}`;
        const confirmed = applyRepoMove(server, GROUPS, plan.order, plan.move);
        expect(confirmed.ok, label).toBe(true);
        if (!confirmed.ok) continue;
        const optimistic = applyRepoMoveLocally(client, plan.order, plan.move);
        expect(layout(optimistic), label).toEqual(layout(toClient(confirmed.repos)));
      }
    }
    // アクティブ 8 件 × 4 つの行き先 − 今いる場所 8 通り = 24
    expect(accepted).toBe(24);
  });
});
