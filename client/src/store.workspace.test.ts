// store のうち「並べて開いた worktree 画面」まわり: 選ぶ・落とす・閉じる・復元する。
// 配置の木そのものの規則は layout/workspaceTree.test.ts。ここは store が足す部分
// (フォーカスの移り方、保存、起動時の復元) を見る。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceLeaves, type WorkspaceNode } from './layout/workspaceTree';

const { apiMock, storage, writes } = vi.hoisted(() => ({
  apiMock: { repos: vi.fn(), repoGroups: vi.fn() },
  storage: new Map<string, string>(),
  writes: [] as string[],
}));

vi.mock('./api', () => ({ api: apiMock }));

vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    writes.push(key);
    storage.set(key, value);
  },
  removeItem: (key: string) => void storage.delete(key),
});

const wt = (path: string) => ({
  path,
  head: 'abc1234',
  branch: 'main',
  isMain: false,
  locked: false,
  status: null,
  agent: { status: 'shell', terminalId: null },
});
const repo = (id: string, paths: string[], archived = false) =>
  archived
    ? { id, path: `/r/${id}`, name: id, pinned: false, archived: true, knownWorktreePaths: paths }
    : { id, path: `/r/${id}`, name: id, pinned: false, archived: false, gitMode: 'root', worktrees: paths.map(wt), error: null };

/** repo r1 に a / b / c、repo r2 に x / y。 */
const REPOS = [repo('r1', ['/wt/a', '/wt/b', '/wt/c']), repo('r2', ['/wt/x', '/wt/y'])];
const sel = (name: string) => ({ repoId: 'abcxy'.indexOf(name) < 3 ? 'r1' : 'r2', worktreePath: `/wt/${name}` });

const paths = (node: WorkspaceNode | null) => workspaceLeaves(node).map((l) => l.worktreePath.replace('/wt/', ''));

/** モジュールを読み直して、まっさらな store を返す (復元は 1 プロセスに 1 回だけなので)。 */
async function freshStore() {
  vi.resetModules();
  const { useDeck } = await import('./store');
  return useDeck;
}

/** 復元を済ませた store (保存データなし = 何も並んでいない)。 */
async function loadedStore(repos: unknown[] = REPOS) {
  apiMock.repos.mockResolvedValue(repos);
  apiMock.repoGroups.mockResolvedValue([]);
  const useDeck = await freshStore();
  await useDeck.getState().refresh();
  return useDeck;
}

const view = (useDeck: Awaited<ReturnType<typeof freshStore>>) => {
  const { selected, workspace } = useDeck.getState();
  return { focus: selected?.worktreePath.replace('/wt/', '') ?? null, open: paths(workspace) };
};

beforeEach(() => {
  storage.clear();
  writes.length = 0;
  apiMock.repos.mockReset();
  apiMock.repoGroups.mockReset();
});

describe('select (一覧のクリック)', () => {
  it('まだ並んでいない worktree は、フォーカス中の画面の右隣へ足されてフォーカスを受ける', async () => {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a'] });
    select(sel('b'));
    expect(view(useDeck)).toEqual({ focus: 'b', open: ['a', 'b'] });
    select(sel('a')); // フォーカスを a へ戻してから c を開くと、a の隣に入る
    select(sel('c'));
    expect(view(useDeck)).toEqual({ focus: 'c', open: ['a', 'c', 'b'] });
  });

  it('既に並んでいる worktree は、並びを変えずにフォーカスだけ移す', async () => {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    select(sel('b'));
    const before = useDeck.getState().workspace;
    select(sel('a'));
    expect(useDeck.getState().workspace).toBe(before);
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a', 'b'] });
  });

  it('何も変わらない選択は、保存も状態の更新もしない (画面の中のクリックごとに呼ばれる)', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    const state = useDeck.getState();
    writes.length = 0;
    useDeck.getState().select(sel('a'));
    expect(useDeck.getState()).toBe(state);
    expect(writes).toEqual([]);
  });

  it('null はワークスペースを離れるだけで、並びは残る。選び直すと並びごと戻る', async () => {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    select(sel('b'));
    select(null);
    expect(view(useDeck)).toEqual({ focus: null, open: ['a', 'b'] });
    select(sel('a'));
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a', 'b'] });
    // 離れているあいだに選んだ新しい worktree は、末尾へ足される
    select(null);
    select(sel('x'));
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['a', 'b', 'x'] });
  });

  it('選択と並びを保存する', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    expect(JSON.parse(storage.get('prontella.selected')!)).toEqual(sel('a'));
    expect(paths(JSON.parse(storage.get('prontella.workspace')!))).toEqual(['a']);
    useDeck.getState().select(null);
    expect(storage.get('prontella.selected')).toBe('null');
    expect(paths(JSON.parse(storage.get('prontella.workspace')!))).toEqual(['a']);
  });
});

describe('closeWorktree (画面を閉じる)', () => {
  async function three() {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    select(sel('b'));
    select(sel('c')); // 並びは a b c、フォーカスは c
    return useDeck;
  }

  // 真理値表: 閉じる画面 × そのときのフォーカス
  it.each([
    ['c', 'c', { focus: 'b', open: ['a', 'b'] }], // フォーカス中を閉じる → 直前の画面へ
    ['a', 'a', { focus: 'b', open: ['b', 'c'] }], // 先頭を閉じる → 直後の画面へ
    ['a', 'c', { focus: 'c', open: ['b', 'c'] }], // フォーカスの無い画面を閉じる → フォーカスは動かない
    ['x', 'c', { focus: 'c', open: ['a', 'b', 'c'] }], // 並んでいないものを閉じる → 何も起きない
  ])('%s を閉じる (フォーカスは %s) → %j', async (target, focus, expected) => {
    const useDeck = await three();
    useDeck.getState().select(sel(focus));
    useDeck.getState().closeWorktree(`/wt/${target}`);
    expect(view(useDeck)).toEqual(expected);
  });

  it('最後の 1 つを閉じると、ワークスペースを離れる', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().closeWorktree('/wt/a');
    expect(view(useDeck)).toEqual({ focus: null, open: [] });
    expect(storage.get('prontella.selected')).toBe('null');
    expect(storage.get('prontella.workspace')).toBe('null');
  });

  it('ワークスペースを離れているあいだに閉じても、並びから外れる (フォーカスは null のまま)', async () => {
    const useDeck = await three();
    useDeck.getState().select(null);
    useDeck.getState().closeWorktree('/wt/b');
    expect(view(useDeck)).toEqual({ focus: null, open: ['a', 'c'] });
  });
});

describe('closeWorktreesOf (repo の削除・アーカイブ)', () => {
  it('その repo の画面だけを全部閉じ、フォーカスは残った画面へ移る', async () => {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    select(sel('x'));
    select(sel('b')); // 並びは a x b、フォーカスは b (r1)
    useDeck.getState().closeWorktreesOf('r1');
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['x'] });
  });

  it('フォーカスが別の repo にあれば、フォーカスは動かない', async () => {
    const useDeck = await loadedStore();
    const { select } = useDeck.getState();
    select(sel('a'));
    select(sel('b'));
    select(sel('x'));
    useDeck.getState().closeWorktreesOf('r1');
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['x'] });
  });

  it('並んでいる画面が全部その repo なら、ワークスペースを離れる', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().select(sel('b'));
    useDeck.getState().closeWorktreesOf('r1');
    expect(view(useDeck)).toEqual({ focus: null, open: [] });
  });

  it('関係ない repo を指しても何も変わらない', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    const state = useDeck.getState();
    useDeck.getState().closeWorktreesOf('r2');
    expect(useDeck.getState()).toBe(state);
  });
});

describe('dropWorktree (ドラッグして落とす)', () => {
  it('落とした worktree がフォーカスを受ける (並んでいなかったものも、動かしたものも)', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().select(sel('b')); // a b、フォーカス b
    useDeck.getState().dropWorktree(sel('x'), '/wt/a', 'left');
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['x', 'a', 'b'] });
    useDeck.getState().dropWorktree(sel('b'), '/wt/x', 'left');
    expect(view(useDeck)).toEqual({ focus: 'b', open: ['b', 'x', 'a'] });
  });

  it('center へ落とすと入れ替わる。フォーカス中の画面が置き換えられても、フォーカスは落とした方', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().select(sel('b')); // フォーカス b
    useDeck.getState().dropWorktree(sel('x'), '/wt/b', 'center');
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['a', 'x'] });
  });

  it('ワークスペースを離れているあいだに落とすと、並びへ足して戻る', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().select(null);
    useDeck.getState().dropWorktree(sel('x'), '/wt/a', 'bottom');
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['a', 'x'] });
  });
});

describe('resizeWorkspace', () => {
  it('境目を動かした比率を保存する', async () => {
    const useDeck = await loadedStore();
    useDeck.getState().select(sel('a'));
    useDeck.getState().select(sel('b'));
    const root = useDeck.getState().workspace!;
    useDeck.getState().resizeWorkspace(root.id, [30, 70]);
    const saved = JSON.parse(storage.get('prontella.workspace')!);
    expect(saved.sizes).toEqual([30, 70]);
  });
});

describe('起動時の復元', () => {
  const split = (names: string[]) => ({
    type: 'split',
    id: 's',
    dir: 'row',
    sizes: names.map(() => 100 / names.length),
    children: names.map((n) => ({ type: 'leaf', id: `id-${n}`, ...sel(n) })),
  });

  async function restoreWith(saved: { selected?: unknown; workspace?: unknown }, repos: unknown[] = REPOS) {
    if ('selected' in saved) storage.set('prontella.selected', JSON.stringify(saved.selected));
    if ('workspace' in saved) storage.set('prontella.workspace', JSON.stringify(saved.workspace));
    return loadedStore(repos);
  }

  it('選択だけが保存されている (並びを保存していなかった頃のデータ) → その 1 画面になる', async () => {
    const useDeck = await restoreWith({ selected: sel('b') });
    expect(view(useDeck)).toEqual({ focus: 'b', open: ['b'] });
    expect(paths(JSON.parse(storage.get('prontella.workspace')!))).toEqual(['b']);
  });

  it('並びとフォーカスをそのまま戻す (境目の比率も)', async () => {
    const saved = { ...split(['a', 'x', 'b']), sizes: [20, 30, 50] };
    const useDeck = await restoreWith({ selected: sel('x'), workspace: saved });
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['a', 'x', 'b'] });
    const root = useDeck.getState().workspace!;
    expect(root.type === 'split' && root.sizes).toEqual([20, 30, 50]);
  });

  it('もう存在しない worktree は並びから外し、外した結果を保存し直す', async () => {
    const repos = [repo('r1', ['/wt/a', '/wt/c']), repo('r2', ['/wt/x'], true)]; // b は消え、r2 はアーカイブ済み
    const useDeck = await restoreWith({ selected: sel('a'), workspace: split(['a', 'b', 'x', 'c']) }, repos);
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a', 'c'] });
    expect(paths(JSON.parse(storage.get('prontella.workspace')!))).toEqual(['a', 'c']);
  });

  it('フォーカスしていた worktree が消えていたら、ワークスペースを離れた状態で始まる (残りの並びは保つ)', async () => {
    const repos = [repo('r1', ['/wt/a', '/wt/c'])];
    const useDeck = await restoreWith({ selected: sel('b'), workspace: split(['a', 'b', 'c']) }, repos);
    expect(view(useDeck)).toEqual({ focus: null, open: ['a', 'c'] });
  });

  it('デッキへ戻った状態 (選択 null) で終えていたら、並びだけを戻す', async () => {
    const useDeck = await restoreWith({ selected: null, workspace: split(['a', 'b']) });
    expect(view(useDeck)).toEqual({ focus: null, open: ['a', 'b'] });
  });

  it('フォーカスが並びに入っていなければ足す (保存が食い違っていた場合)', async () => {
    const useDeck = await restoreWith({ selected: sel('x'), workspace: split(['a', 'b']) });
    expect(view(useDeck)).toEqual({ focus: 'x', open: ['a', 'b', 'x'] });
  });

  it('並びの保存データが壊れていても、選択の 1 画面で始まる', async () => {
    storage.set('prontella.selected', JSON.stringify(sel('a')));
    storage.set('prontella.workspace', '{not json');
    const useDeck = await loadedStore();
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a'] });
  });

  it('何も保存されていなければ、何も並んでいない', async () => {
    const useDeck = await loadedStore();
    expect(view(useDeck)).toEqual({ focus: null, open: [] });
  });

  it('復元は最初の成功時に 1 回だけ。あとの取得では、消えた worktree の画面も並びに残す', async () => {
    const useDeck = await restoreWith({ selected: sel('a'), workspace: split(['a', 'b']) });
    // 取得結果から b が (一時的に) 消える
    apiMock.repos.mockResolvedValue([repo('r1', ['/wt/a', '/wt/c'])]);
    await useDeck.getState().refresh();
    expect(view(useDeck)).toEqual({ focus: 'a', open: ['a', 'b'] });
  });
});
