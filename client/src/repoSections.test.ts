import { describe, expect, it } from 'vitest';
import {
  applyRepoMeta,
  applyRepoMoveLocally,
  buildSections,
  groupIdOfSection,
  groupSectionKey,
  isActive,
  isArchived,
  moveByOffset,
  moveGroupByOffset,
  moveWithinSection,
  nearestRect,
  planGroupChange,
  planGroupMove,
  planRepoMove,
  sectionize,
  sortBySection,
  type RepoDropTarget,
  type SectionKey,
} from './repoSections';
import type { ActiveRepo, ArchivedRepo, Repo, RepoGroup, RepoMeta, Worktree } from './types';

function worktree(path: string, overrides: Partial<Worktree> = {}): Worktree {
  return {
    path,
    head: 'abc123',
    branch: 'main',
    isMain: true,
    locked: false,
    status: null,
    agent: { status: 'none', terminalId: null },
    ...overrides,
  };
}

function activeRepo(id: string, overrides: Partial<ActiveRepo> = {}): ActiveRepo {
  return {
    id,
    path: `C:/repos/${id}`,
    name: id,
    pinned: false,
    archived: false,
    gitMode: 'root',
    worktrees: [worktree(`C:/repos/${id}`)],
    error: null,
    ...overrides,
  };
}

function archivedRepo(id: string, overrides: Partial<ArchivedRepo> = {}): ArchivedRepo {
  return {
    id,
    path: `C:/repos/${id}`,
    name: id,
    pinned: false,
    archived: true,
    knownWorktreePaths: [],
    ...overrides,
  };
}

describe('isActive / isArchived', () => {
  it('classifies an ActiveRepo as active and an ArchivedRepo as archived', () => {
    const active = activeRepo('a');
    const archived = archivedRepo('b');
    expect(isActive(active)).toBe(true);
    expect(isArchived(active)).toBe(false);
    expect(isActive(archived)).toBe(false);
    expect(isArchived(archived)).toBe(true);
  });

  it(
    'treats an object with a missing "archived" key as active ' +
      '(D0 safety net: a server that forgets to set archived must not empty the sidebar)',
    () => {
      const malformed: Partial<ActiveRepo> = activeRepo('c');
      delete malformed.archived;
      expect(isActive(malformed as unknown as Repo)).toBe(true);
      expect(isArchived(malformed as unknown as Repo)).toBe(false);
    },
  );
});

describe('sectionize', () => {
  it('splits into pinned/normal/archived while preserving array order within each group', () => {
    const repos: Repo[] = [
      activeRepo('n1'),
      activeRepo('p1', { pinned: true }),
      archivedRepo('ar1'),
      activeRepo('n2'),
      activeRepo('p2', { pinned: true }),
      archivedRepo('ar2'),
    ];
    const result = sectionize(repos);
    expect(result.pinned.map((r) => r.id)).toEqual(['p1', 'p2']);
    expect(result.normal.map((r) => r.id)).toEqual(['n1', 'n2']);
    expect(result.archived.map((r) => r.id)).toEqual(['ar1', 'ar2']);
  });

  it('returns empty arrays for an empty input', () => {
    expect(sectionize([])).toEqual({ pinned: [], normal: [], archived: [] });
  });

  it('handles an all-archived input', () => {
    const repos: Repo[] = [archivedRepo('a'), archivedRepo('b')];
    const result = sectionize(repos);
    expect(result.pinned).toEqual([]);
    expect(result.normal).toEqual([]);
    expect(result.archived.map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('moveWithinSection', () => {
  const repos: Repo[] = [
    activeRepo('n1'),
    activeRepo('n2'),
    activeRepo('n3'),
    activeRepo('p1', { pinned: true }),
    archivedRepo('a1'),
  ];

  it('moves within the same section, before the target', () => {
    expect(moveWithinSection(repos, 'n3', 'n1', 'before')).toEqual(['n3', 'n1', 'n2', 'p1', 'a1']);
  });

  it('moves within the same section, after the target', () => {
    expect(moveWithinSection(repos, 'n1', 'n3', 'after')).toEqual(['n2', 'n3', 'n1', 'p1', 'a1']);
  });

  it('returns null for a cross-section move', () => {
    expect(moveWithinSection(repos, 'n1', 'p1', 'before')).toBeNull();
  });

  it('returns null for moving onto itself', () => {
    expect(moveWithinSection(repos, 'n1', 'n1', 'before')).toBeNull();
  });

  it('returns null for an unknown dragged id', () => {
    expect(moveWithinSection(repos, 'ghost', 'n1', 'before')).toBeNull();
  });

  it('returns null for an unknown target id', () => {
    expect(moveWithinSection(repos, 'n1', 'ghost', 'before')).toBeNull();
  });

  it('the resulting id list contains every input repo exactly once', () => {
    const result = moveWithinSection(repos, 'n2', 'n1', 'after');
    expect(result).not.toBeNull();
    expect([...result!].sort()).toEqual(repos.map((r) => r.id).sort());
  });
});

describe('moveByOffset', () => {
  const repos: Repo[] = [
    activeRepo('n1'),
    activeRepo('n2'),
    activeRepo('n3'),
    activeRepo('p1', { pinned: true }),
    archivedRepo('a1'),
  ];

  it('returns null when already at the top of its section', () => {
    expect(moveByOffset(repos, 'n1', -1)).toBeNull();
  });

  it('returns null when already at the bottom of its section', () => {
    expect(moveByOffset(repos, 'n3', 1)).toBeNull();
  });

  it('moves down by one within the section', () => {
    expect(moveByOffset(repos, 'n1', 1)).toEqual(['n2', 'n1', 'n3', 'p1', 'a1']);
  });

  it('moves up by one within the section', () => {
    expect(moveByOffset(repos, 'n3', -1)).toEqual(['n1', 'n3', 'n2', 'p1', 'a1']);
  });

  it('never crosses a section boundary (a single-member section has no valid offset target)', () => {
    expect(moveByOffset(repos, 'p1', 1)).toBeNull();
    expect(moveByOffset(repos, 'p1', -1)).toBeNull();
  });
});

describe('applyRepoMeta', () => {
  it('reorders local repos to match the meta order', () => {
    const repos: Repo[] = [activeRepo('a'), activeRepo('b'), activeRepo('c')];
    const meta: RepoMeta[] = [
      { id: 'c', pinned: false, archived: false },
      { id: 'a', pinned: false, archived: false },
      { id: 'b', pinned: false, archived: false },
    ];
    const { repos: result, needsRefresh } = applyRepoMeta(repos, meta);
    expect(result.map((r) => r.id)).toEqual(['c', 'a', 'b']);
    expect(needsRefresh).toBe(false);
  });

  it('converts an active repo to archived locally (knownWorktreePaths: [])', () => {
    const repos: Repo[] = [activeRepo('a')];
    const meta: RepoMeta[] = [{ id: 'a', pinned: false, archived: true }];
    const { repos: result, needsRefresh } = applyRepoMeta(repos, meta);
    expect(result).toEqual([
      { id: 'a', path: 'C:/repos/a', name: 'a', pinned: false, archived: true, knownWorktreePaths: [] },
    ]);
    expect(needsRefresh).toBe(false);
  });

  it('excludes an archived-to-active transition from the result and reports needsRefresh', () => {
    const repos: Repo[] = [archivedRepo('a')];
    const meta: RepoMeta[] = [{ id: 'a', pinned: false, archived: false }];
    const { repos: result, needsRefresh } = applyRepoMeta(repos, meta);
    expect(result).toEqual([]);
    expect(needsRefresh).toBe(true);
  });

  it('does not set needsRefresh for a pinned-only change on an active repo', () => {
    const repos: Repo[] = [activeRepo('a', { pinned: false })];
    const meta: RepoMeta[] = [{ id: 'a', pinned: true, archived: false }];
    const { repos: result, needsRefresh } = applyRepoMeta(repos, meta);
    expect(needsRefresh).toBe(false);
    expect(result[0]).toMatchObject({ id: 'a', pinned: true, archived: false });
  });

  it('drops local repos that are absent from meta', () => {
    const repos: Repo[] = [activeRepo('a'), activeRepo('b')];
    const meta: RepoMeta[] = [{ id: 'a', pinned: false, archived: false }];
    const { repos: result } = applyRepoMeta(repos, meta);
    expect(result.map((r) => r.id)).toEqual(['a']);
  });

  it('ignores meta ids that are absent locally', () => {
    const repos: Repo[] = [activeRepo('a')];
    const meta: RepoMeta[] = [
      { id: 'ghost', pinned: false, archived: false },
      { id: 'a', pinned: false, archived: false },
    ];
    const { repos: result } = applyRepoMeta(repos, meta);
    expect(result.map((r) => r.id)).toEqual(['a']);
  });
});

// ---- グループ ----------------------------------------------------------------

const GROUPS: RepoGroup[] = [
  { id: 'g1', name: 'Work' },
  { id: 'g2', name: 'Private' },
  { id: 'g3', name: 'OSS' }, // 空のグループ
];

// ピン留め → 通常 → アーカイブに分割済みの並び。通常の中はわざとグループを混在させる
// (グループ内の並び = 平坦な配列の相対順、を試すため)。u2 は消えたグループを指している。
function groupedRepos(): Repo[] {
  return [
    activeRepo('p1', { pinned: true, group: 'g1' }),
    activeRepo('p2', { pinned: true, group: null }),
    activeRepo('a1', { group: 'g1' }),
    activeRepo('b1', { group: 'g2' }),
    activeRepo('a2', { group: 'g1' }),
    activeRepo('u1', { group: null }),
    activeRepo('b2', { group: 'g2' }),
    activeRepo('u2', { group: 'gone' }),
    archivedRepo('x1', { group: 'g1' }),
    archivedRepo('x2'),
  ];
}

/** サイドバーに描かれる形: セクションキー → そのセクションの id の並び (空のグループも含む) */
function layout(repos: Repo[], groups: RepoGroup[] = GROUPS): Record<SectionKey, string[]> {
  const s = buildSections(repos, groups);
  const result: Record<SectionKey, string[]> = {
    pinned: s.pinned.map((r) => r.id),
    ungrouped: s.ungrouped.map((r) => r.id),
    archived: s.archived.map((r) => r.id),
  };
  for (const { group, repos: members } of s.groups) result[groupSectionKey(group.id)] = members.map((r) => r.id);
  return result;
}

function sectionOfId(view: Record<SectionKey, string[]>, id: string): SectionKey {
  const found = Object.keys(view).find((key) => view[key].includes(id));
  if (!found) throw new Error(`repo ${id} がどのセクションにも無い`);
  return found;
}

describe('section keys', () => {
  it('groupSectionKey と groupIdOfSection は往復する', () => {
    expect(groupIdOfSection(groupSectionKey('abc'))).toBe('abc');
    // グループ id に ":" が含まれても先頭の接頭辞だけを剥がす
    expect(groupIdOfSection(groupSectionKey('a:b'))).toBe('a:b');
  });

  it('グループ以外のセクションは null', () => {
    for (const key of ['pinned', 'archived', 'ungrouped', '']) expect(groupIdOfSection(key)).toBeNull();
  });
});

describe('buildSections', () => {
  it('ピン留めとアーカイブはグループ横断で 1 か所に集め、通常だけをグループに分ける', () => {
    expect(layout(groupedRepos())).toEqual({
      pinned: ['p1', 'p2'],
      'group:g1': ['a1', 'a2'],
      'group:g2': ['b1', 'b2'],
      'group:g3': [],
      ungrouped: ['u1', 'u2'],
      archived: ['x1', 'x2'],
    });
  });

  it('グループの並びは groups の配列順 (repos に現れる順ではない)', () => {
    const reversed = [...GROUPS].reverse();
    const s = buildSections(groupedRepos(), reversed);
    expect(s.groups.map((g) => g.group.id)).toEqual(['g3', 'g2', 'g1']);
  });

  it('グループが 1 つも無ければ、通常の repo は全部「グループなし」に入る (所属 id が残っていても)', () => {
    expect(layout(groupedRepos(), [])).toEqual({
      pinned: ['p1', 'p2'],
      ungrouped: ['a1', 'b1', 'a2', 'u1', 'b2', 'u2'],
      archived: ['x1', 'x2'],
    });
  });

  it('group キーが欠落した repo (古いサーバーの応答) は「グループなし」に入る', () => {
    const repos: Repo[] = [activeRepo('a'), activeRepo('b', { group: 'g1' })];
    expect(layout(repos).ungrouped).toEqual(['a']);
    expect(layout(repos)['group:g1']).toEqual(['b']);
  });
});

describe('sortBySection', () => {
  it('ピン留め → 通常 → アーカイブの安定分割 (グループでは並べ替えない)', () => {
    const shuffled: Repo[] = [
      archivedRepo('x1'),
      activeRepo('b1', { group: 'g2' }),
      activeRepo('p1', { pinned: true }),
      activeRepo('a1', { group: 'g1' }),
      archivedRepo('x2'),
      activeRepo('p2', { pinned: true }),
    ];
    expect(sortBySection(shuffled).map((r) => r.id)).toEqual(['p1', 'p2', 'b1', 'a1', 'x1', 'x2']);
  });
});

describe('moveByOffset (グループあり)', () => {
  const repos = groupedRepos();

  it('同じグループの隣と入れ替わる (平坦な配列で間に別グループが挟まっていても)', () => {
    const order = moveByOffset(repos, 'a2', -1, GROUPS);
    expect(order).not.toBeNull();
    expect(layout(applyRepoMoveLocally(repos, order!))['group:g1']).toEqual(['a2', 'a1']);
    // 他のグループの並びは変わらない
    expect(layout(applyRepoMoveLocally(repos, order!))['group:g2']).toEqual(['b1', 'b2']);
  });

  it('グループの端では null (別のグループへ跨がない)', () => {
    expect(moveByOffset(repos, 'a1', -1, GROUPS)).toBeNull();
    expect(moveByOffset(repos, 'a2', 1, GROUPS)).toBeNull();
    expect(moveByOffset(repos, 'b1', -1, GROUPS)).toBeNull();
    expect(moveByOffset(repos, 'u2', 1, GROUPS)).toBeNull();
  });

  it('groups を渡さなければ従来どおり、通常の repo 全体を 1 つのセクションとして動かす', () => {
    expect(moveByOffset(repos, 'a2', -1)).toEqual(['p1', 'p2', 'a1', 'a2', 'b1', 'u1', 'b2', 'u2', 'x1', 'x2']);
  });
});

describe('planRepoMove', () => {
  const repos = groupedRepos();
  const ids = repos.map((r) => r.id);
  const sectionKeys: SectionKey[] = ['pinned', 'group:g1', 'group:g2', 'group:g3', 'ungrouped', 'archived'];
  const targets: RepoDropTarget[] = [
    ...ids.flatMap((id): RepoDropTarget[] => [
      { kind: 'repo', id, position: 'before' },
      { kind: 'repo', id, position: 'after' },
    ]),
    ...sectionKeys.map((section): RepoDropTarget => ({ kind: 'section', section })),
  ];
  const before = layout(repos);

  // 全てのドラッグ元 (10) × 全ての落とし先 (repo 10 件の前後 + 見出し 6 = 26) = 260 通りを、
  // 「落とした後にサイドバーがどう見えるか」で検査する。個別の期待値を手で並べるのではなく、
  // どの組み合わせにも成り立つべき性質を全件に当てる。
  it('全組み合わせ: 落とせるのはアーカイブの境界を跨がないときだけ / 落とした repo だけが指定の位置へ動く', () => {
    let accepted = 0;
    let rejected = 0;
    for (const draggedId of ids) {
      for (const target of targets) {
        const label = `${draggedId} → ${JSON.stringify(target)}`;
        const plan = planRepoMove(repos, GROUPS, draggedId, target);
        const targetSection = target.kind === 'repo' ? sectionOfId(before, target.id) : target.section;
        const crossesArchive = (sectionOfId(before, draggedId) === 'archived') !== (targetSection === 'archived');

        // (1) 落とせる / 落とせないの判定
        expect(plan === null, label).toBe(crossesArchive);
        if (!plan) {
          rejected += 1;
          continue;
        }
        accepted += 1;

        // (2) order は全 id の順列 (repo を失わない・増やさない)
        expect([...plan.order].sort(), label).toEqual([...ids].sort());

        const after = layout(applyRepoMoveLocally(repos, plan.order, plan.move));

        // (3) 自分自身の上は「何も変わらない」。それ以外は狙ったセクションに入っている
        const onSelf = target.kind === 'repo' && target.id === draggedId;
        if (!onSelf) expect(sectionOfId(after, draggedId), label).toBe(targetSection);

        // (4) 位置: カードへ落としたらそのカードの直前 / 直後、見出しへ落としたら先頭
        if (!onSelf) {
          const members = after[targetSection];
          const at = members.indexOf(draggedId);
          if (target.kind === 'repo') {
            const anchor = members.indexOf(target.id);
            expect(at - anchor, label).toBe(target.position === 'before' ? -1 : 1);
          } else {
            expect(at, label).toBe(0);
          }
        }

        // (5) 動かした 1 件を除けば、どのセクションの並びも元のまま
        for (const key of sectionKeys) {
          expect(after[key].filter((id) => id !== draggedId), `${label} / ${key}`).toEqual(
            before[key].filter((id) => id !== draggedId),
          );
        }

        // (6) noop は「見た目が 1 つも変わらない」ときに限って立つ
        expect(plan.noop, label).toBe(JSON.stringify(after) === JSON.stringify(before));
      }
    }
    // 数が合っていること (全件 null で素通り、のような空振りを防ぐ)。内訳は
    // server/repoGroups.test.ts の同じ表と同じ: 落とせる 178 / 落とせない 82
    expect({ accepted, rejected }).toEqual({ accepted: 178, rejected: 82 });
  });

  it('同じグループの中の並べ替えには move を付けない (所属もピン留めも変わらない)', () => {
    const plan = planRepoMove(repos, GROUPS, 'a2', { kind: 'repo', id: 'a1', position: 'before' });
    expect(plan).toEqual({
      order: ['p1', 'p2', 'a2', 'a1', 'b1', 'u1', 'b2', 'u2', 'x1', 'x2'],
      noop: false,
    });
  });

  it('別のグループへ落とすと group だけが付く', () => {
    const plan = planRepoMove(repos, GROUPS, 'a1', { kind: 'repo', id: 'b2', position: 'after' });
    expect(plan?.move).toEqual({ id: 'a1', group: 'g2' });
  });

  it('グループなしへ落とすと group: null', () => {
    const plan = planRepoMove(repos, GROUPS, 'a1', { kind: 'repo', id: 'u1', position: 'before' });
    expect(plan?.move).toEqual({ id: 'a1', group: null });
  });

  it('ピン留め欄へ落とすと pinned: true だけが付き、所属グループには触れない', () => {
    const plan = planRepoMove(repos, GROUPS, 'b1', { kind: 'repo', id: 'p2', position: 'after' });
    expect(plan?.move).toEqual({ id: 'b1', pinned: true });
    // 平坦な並びの上では b1 は p2 の直後 = 元と同じ位置関係でも、ピン留めが変わるので noop ではない
    const first = planRepoMove(repos, GROUPS, 'a1', { kind: 'repo', id: 'p2', position: 'after' });
    expect(first?.order).toEqual(ids);
    expect(first?.noop).toBe(false);
  });

  it('ピン留め中の repo を元のグループへ落とすと pinned: false だけ (所属は既に合っている)', () => {
    const plan = planRepoMove(repos, GROUPS, 'p1', { kind: 'section', section: 'group:g1' });
    expect(plan?.move).toEqual({ id: 'p1', pinned: false });
  });

  it('ピン留め中の repo を別のグループへ落とすと pinned: false と group の両方', () => {
    const plan = planRepoMove(repos, GROUPS, 'p1', { kind: 'section', section: 'group:g3' });
    expect(plan?.move).toEqual({ id: 'p1', pinned: false, group: 'g3' });
  });

  it('消えたグループを指す repo は「グループなし」の一員として扱う (group を送り直さない)', () => {
    const plan = planRepoMove(repos, GROUPS, 'u2', { kind: 'repo', id: 'u1', position: 'before' });
    expect(plan).toEqual({
      order: ['p1', 'p2', 'a1', 'b1', 'a2', 'u2', 'u1', 'b2', 'x1', 'x2'],
      noop: false,
    });
  });

  it('空のグループへ落とすと、並びは変えず所属だけ変える', () => {
    const plan = planRepoMove(repos, GROUPS, 'u1', { kind: 'section', section: 'group:g3' });
    expect(plan).toEqual({ order: ids, move: { id: 'u1', group: 'g3' }, noop: false });
  });

  it('今いる位置へ落とす (直前の repo の直後 / 自分のセクションの先頭) は noop', () => {
    expect(planRepoMove(repos, GROUPS, 'a2', { kind: 'repo', id: 'a1', position: 'after' })?.noop).toBe(true);
    expect(planRepoMove(repos, GROUPS, 'a1', { kind: 'section', section: 'group:g1' })?.noop).toBe(true);
    expect(planRepoMove(repos, GROUPS, 'a1', { kind: 'repo', id: 'a1', position: 'before' })?.noop).toBe(true);
  });

  it('アーカイブ済みはアーカイブ欄の中でだけ並べ替えられ、move は付かない', () => {
    expect(planRepoMove(repos, GROUPS, 'x2', { kind: 'repo', id: 'x1', position: 'before' })).toEqual({
      order: ['p1', 'p2', 'a1', 'b1', 'a2', 'u1', 'b2', 'u2', 'x2', 'x1'],
      noop: false,
    });
    expect(planRepoMove(repos, GROUPS, 'x1', { kind: 'section', section: 'group:g1' })).toBeNull();
    expect(planRepoMove(repos, GROUPS, 'a1', { kind: 'section', section: 'archived' })).toBeNull();
  });

  it('未知の id / 存在しないセクションは null', () => {
    expect(planRepoMove(repos, GROUPS, 'ghost', { kind: 'repo', id: 'a1', position: 'before' })).toBeNull();
    expect(planRepoMove(repos, GROUPS, 'a1', { kind: 'repo', id: 'ghost', position: 'before' })).toBeNull();
    for (const section of ['group:ghost', 'group:', 'group', 'nope', '', '__proto__']) {
      expect(planRepoMove(repos, GROUPS, 'a1', { kind: 'section', section }), section).toBeNull();
    }
  });

  it('入力の repos を書き換えない', () => {
    const snapshot = JSON.stringify(repos);
    for (const draggedId of ids) for (const target of targets) planRepoMove(repos, GROUPS, draggedId, target);
    expect(JSON.stringify(repos)).toBe(snapshot);
  });
});

describe('planGroupChange (メニューの「グループへ移動」)', () => {
  const repos = groupedRepos();

  it('移動先グループの末尾に入る', () => {
    const plan = planGroupChange(repos, GROUPS, 'a1', 'g2');
    expect(plan?.move).toEqual({ id: 'a1', group: 'g2' });
    const after = layout(applyRepoMoveLocally(repos, plan!.order, plan!.move));
    expect(after['group:g2']).toEqual(['b1', 'b2', 'a1']);
    expect(after['group:g1']).toEqual(['a2']);
  });

  it('グループから外すと「グループなし」の末尾に入る', () => {
    const plan = planGroupChange(repos, GROUPS, 'b1', null);
    const after = layout(applyRepoMoveLocally(repos, plan!.order, plan!.move));
    expect(after.ungrouped).toEqual(['u1', 'u2', 'b1']);
  });

  it('ピン留め中は所属だけ変え、ピン留め欄の中の並びは動かさない', () => {
    const plan = planGroupChange(repos, GROUPS, 'p1', 'g2');
    expect(plan).toEqual({ order: repos.map((r) => r.id), move: { id: 'p1', group: 'g2' } });
    expect(layout(applyRepoMoveLocally(repos, plan!.order, plan!.move)).pinned).toEqual(['p1', 'p2']);
  });

  it('既にそこにいる / アーカイブ済み / 未知の id / 存在しないグループは null', () => {
    expect(planGroupChange(repos, GROUPS, 'a1', 'g1')).toBeNull();
    expect(planGroupChange(repos, GROUPS, 'u1', null)).toBeNull();
    expect(planGroupChange(repos, GROUPS, 'u2', null)).toBeNull(); // 消えたグループ = グループなし
    expect(planGroupChange(repos, GROUPS, 'x1', 'g2')).toBeNull();
    expect(planGroupChange(repos, GROUPS, 'ghost', 'g2')).toBeNull();
    expect(planGroupChange(repos, GROUPS, 'a1', 'ghost')).toBeNull();
  });
});

describe('planGroupMove / moveGroupByOffset', () => {
  it('対象の直前 / 直後へ動かす', () => {
    expect(planGroupMove(GROUPS, 'g3', 'g1', 'before')).toEqual({ order: ['g3', 'g1', 'g2'], noop: false });
    expect(planGroupMove(GROUPS, 'g1', 'g3', 'after')).toEqual({ order: ['g2', 'g3', 'g1'], noop: false });
    expect(planGroupMove(GROUPS, 'g1', 'g2', 'after')).toEqual({ order: ['g2', 'g1', 'g3'], noop: false });
  });

  it('自分自身 / 今いる位置は noop', () => {
    expect(planGroupMove(GROUPS, 'g2', 'g2', 'before')).toEqual({ order: ['g1', 'g2', 'g3'], noop: true });
    expect(planGroupMove(GROUPS, 'g2', 'g1', 'after')?.noop).toBe(true);
    expect(planGroupMove(GROUPS, 'g2', 'g3', 'before')?.noop).toBe(true);
  });

  it('未知の id は null', () => {
    expect(planGroupMove(GROUPS, 'ghost', 'g1', 'before')).toBeNull();
    expect(planGroupMove(GROUPS, 'g1', 'ghost', 'before')).toBeNull();
  });

  it('全組み合わせで、グループを失わず・増やさず、対象の直前 / 直後に入る', () => {
    const ids = GROUPS.map((g) => g.id);
    for (const dragged of ids) {
      for (const target of ids) {
        for (const position of ['before', 'after'] as const) {
          const plan = planGroupMove(GROUPS, dragged, target, position);
          expect(plan).not.toBeNull();
          expect([...plan!.order].sort()).toEqual([...ids].sort());
          if (dragged === target) continue;
          const delta = plan!.order.indexOf(dragged) - plan!.order.indexOf(target);
          expect(delta, `${dragged} ${position} ${target}`).toBe(position === 'before' ? -1 : 1);
        }
      }
    }
  });

  it('moveGroupByOffset は 1 つ上 / 下へ動かし、端では null', () => {
    expect(moveGroupByOffset(GROUPS, 'g2', -1)).toEqual(['g2', 'g1', 'g3']);
    expect(moveGroupByOffset(GROUPS, 'g2', 1)).toEqual(['g1', 'g3', 'g2']);
    expect(moveGroupByOffset(GROUPS, 'g1', -1)).toBeNull();
    expect(moveGroupByOffset(GROUPS, 'g3', 1)).toBeNull();
    expect(moveGroupByOffset(GROUPS, 'ghost', 1)).toBeNull();
  });
});

describe('nearestRect', () => {
  // 3 枚のカードが 8px の隙間で並んでいる: [0,40] [48,88] [96,136]
  const rects = [
    { top: 0, bottom: 40 },
    { top: 48, bottom: 88 },
    { top: 96, bottom: 136 },
  ];

  it('矩形の中では、中点より上が before / 下が after', () => {
    expect(nearestRect(rects, 10)).toEqual({ index: 0, position: 'before' });
    expect(nearestRect(rects, 30)).toEqual({ index: 0, position: 'after' });
    expect(nearestRect(rects, 60)).toEqual({ index: 1, position: 'before' });
    expect(nearestRect(rects, 80)).toEqual({ index: 1, position: 'after' });
  });

  // 旧実装はここが「落とせない場所」だった (repo 名の行の上でしか落とせなかった)。
  it('隙間では近い方の矩形へ寄せる (どちらを選んでも同じ挿入位置になる)', () => {
    expect(nearestRect(rects, 42)).toEqual({ index: 0, position: 'after' });
    expect(nearestRect(rects, 46)).toEqual({ index: 1, position: 'before' });
    expect(nearestRect(rects, 91)).toEqual({ index: 1, position: 'after' });
    expect(nearestRect(rects, 93)).toEqual({ index: 2, position: 'before' });
  });

  it('一覧の上端より上 / 下端より下でも、端の矩形へ寄せる', () => {
    expect(nearestRect(rects, -50)).toEqual({ index: 0, position: 'before' });
    expect(nearestRect(rects, 1000)).toEqual({ index: 2, position: 'after' });
  });

  it('y の全域で必ずどれかに決まる (候補がある限り null にならない)', () => {
    for (let y = -20; y <= 160; y += 0.5) expect(nearestRect(rects, y), `y=${y}`).not.toBeNull();
  });

  it('隙間のちょうど中央は先に並んでいる方 (同じ挿入位置なので実害は無いが、結果を固定する)', () => {
    expect(nearestRect(rects, 44)).toEqual({ index: 0, position: 'after' });
  });

  it('高さ 0 の矩形 (display:none の中など) は候補にしない', () => {
    const withHidden = [{ top: 0, bottom: 0 }, ...rects.slice(1)];
    expect(nearestRect(withHidden, 0)).toEqual({ index: 1, position: 'before' });
    expect(nearestRect([{ top: 5, bottom: 5 }], 5)).toBeNull();
  });

  it('候補が無ければ null', () => {
    expect(nearestRect([], 10)).toBeNull();
  });
});

describe('applyRepoMoveLocally', () => {
  it('order に無い id は元の相対順で末尾に残す (repo を失わない)', () => {
    const repos: Repo[] = [activeRepo('a'), activeRepo('b'), activeRepo('c')];
    expect(applyRepoMoveLocally(repos, ['c']).map((r) => r.id)).toEqual(['c', 'a', 'b']);
  });

  it('order の重複と未知の id を無視する', () => {
    const repos: Repo[] = [activeRepo('a'), activeRepo('b')];
    expect(applyRepoMoveLocally(repos, ['b', 'ghost', 'b', 'a']).map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('アーカイブ済みに対する pinned は無視し、アーカイブのまま保つ', () => {
    const repos: Repo[] = [activeRepo('a'), archivedRepo('x')];
    const result = applyRepoMoveLocally(repos, ['a', 'x'], { id: 'x', pinned: true, group: 'g1' });
    expect(result[1]).toMatchObject({ id: 'x', archived: true, pinned: false, group: 'g1' });
  });

  it('move.group が undefined なら所属を変えない / null なら外す', () => {
    const repos: Repo[] = [activeRepo('a', { group: 'g1' })];
    expect(applyRepoMoveLocally(repos, ['a'], { id: 'a', pinned: true })[0]).toMatchObject({ group: 'g1', pinned: true });
    expect(applyRepoMoveLocally(repos, ['a'], { id: 'a', group: null })[0]).toMatchObject({ group: null });
  });
});

describe('applyRepoMeta (所属グループ)', () => {
  it('meta の group をローカルへ反映する', () => {
    const repos: Repo[] = [activeRepo('a', { group: 'g1' }), activeRepo('b', { group: null })];
    const meta: RepoMeta[] = [
      { id: 'a', pinned: false, archived: false, group: null },
      { id: 'b', pinned: false, archived: false, group: 'g2' },
    ];
    const { repos: result } = applyRepoMeta(repos, meta);
    expect(result.map((r) => r.group)).toEqual([null, 'g2']);
  });

  it('meta に group が無い (古いサーバー) ときはローカルの所属を保つ', () => {
    const repos: Repo[] = [activeRepo('a', { group: 'g1' })];
    const { repos: result } = applyRepoMeta(repos, [{ id: 'a', pinned: true, archived: false }]);
    expect(result[0]).toMatchObject({ group: 'g1', pinned: true });
  });

  it('アーカイブへ変換しても所属を持ち越す (解除したら元のグループへ戻れるように)', () => {
    const repos: Repo[] = [activeRepo('a', { group: 'g1' })];
    const { repos: result } = applyRepoMeta(repos, [{ id: 'a', pinned: false, archived: true, group: 'g1' }]);
    expect(result).toEqual([
      { id: 'a', path: 'C:/repos/a', name: 'a', pinned: false, archived: true, group: 'g1', knownWorktreePaths: [] },
    ]);
  });

  it('アーカイブ済みの所属が変わらなければ同じ参照を返す', () => {
    const archived = archivedRepo('x', { group: 'g1' });
    const { repos: result } = applyRepoMeta([archived], [{ id: 'x', pinned: false, archived: true, group: 'g1' }]);
    expect(result[0]).toBe(archived);
  });
});
