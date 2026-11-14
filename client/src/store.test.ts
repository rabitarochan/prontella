import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveRepo } from './types';

// api はネットワークに出るのでモックする。store.ts はこれ以外に外部依存を持たない
// (localStorage へのアクセスは全て try/catch されており、Node 上でも例外にならない)。
const reposMock = vi.fn();
// refresh() は repos と groups を並行に取る。groups 側のモックが無いと refresh() が毎回
// 失敗パスへ落ち、呼び出し回数だけを見るテストは「成功したつもり」で通り続けてしまう。
const groupsMock = vi.fn();
const reorderReposMock = vi.fn();
const createGroupMock = vi.fn();
const reorderGroupsMock = vi.fn();
vi.mock('./api', () => ({
  api: {
    repos: () => reposMock(),
    repoGroups: () => groupsMock(),
    reorderRepos: (...args: unknown[]) => reorderReposMock(...args),
    createRepoGroup: (...args: unknown[]) => createGroupMock(...args),
    reorderRepoGroups: (...args: unknown[]) => reorderGroupsMock(...args),
  },
}));

const { useDeck } = await import('./store');

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const repo = (name: string): ActiveRepo => ({
  id: name, path: 'C:/x/' + name, name, pinned: false, archived: false,
  gitMode: 'root', worktrees: [], error: null,
});

beforeEach(() => {
  reposMock.mockReset();
  groupsMock.mockReset();
  groupsMock.mockResolvedValue([]);
  reorderReposMock.mockReset();
  createGroupMock.mockReset();
  reorderGroupsMock.mockReset();
  useDeck.setState({ repos: [], groups: [], loaded: false, selected: null, error: null });
});

describe('useDeck.refresh の in-flight 相乗り', () => {
  it('reuseInFlight を渡した呼び出しは進行中の取得に相乗りする', async () => {
    const d = deferred<unknown[]>();
    reposMock.mockReturnValue(d.promise);
    const { refresh } = useDeck.getState();

    const a = refresh({ reuseInFlight: true });
    const b = refresh({ reuseInFlight: true });
    d.resolve([repo('r1')]);
    await Promise.all([a, b]);

    expect(reposMock).toHaveBeenCalledTimes(1);
  });

  it('完了後は in-flight が解放され、次の呼び出しが新しく取得する', async () => {
    // 回帰テスト: finally() は新しい Promise を返すため、格納した Promise と
    // 比較しないと in-flight が永久に解放されず、以後のポーリングが全部
    // 相乗りして止まる (実ブラウザーで 45 秒に 1 回しか飛ばない状態になった)。
    reposMock.mockResolvedValue([repo('r1')]);
    const { refresh } = useDeck.getState();

    await refresh({ reuseInFlight: true });
    await refresh({ reuseInFlight: true });
    await refresh({ reuseInFlight: true });

    expect(reposMock).toHaveBeenCalledTimes(3);
  });

  it('取得が失敗しても in-flight は解放される', async () => {
    reposMock.mockRejectedValueOnce(new Error('通信失敗')).mockResolvedValue([repo('r1')]);
    const { refresh } = useDeck.getState();

    await refresh({ reuseInFlight: true });
    expect(useDeck.getState().error).toBe('通信失敗');
    await refresh({ reuseInFlight: true });

    expect(reposMock).toHaveBeenCalledTimes(2);
    expect(useDeck.getState().error).toBeNull();
  });

  it('reuseInFlight を渡さない呼び出し (変異直後) は進行中の取得に相乗りしない', async () => {
    const d = deferred<unknown[]>();
    reposMock.mockReturnValueOnce(d.promise).mockResolvedValue([repo('r2')]);
    const { refresh } = useDeck.getState();

    const poll = refresh({ reuseInFlight: true }); // 変異前に始まったポーリング
    const afterMutation = refresh();               // 変異直後の refresh
    d.resolve([repo('r1')]);
    await Promise.all([poll, afterMutation]);

    // 相乗りしていれば 1 回で済んでしまう。必ず自前で取り直すこと。
    expect(reposMock).toHaveBeenCalledTimes(2);
  });

  it('成功した取得はエラーを残さない (上のテスト群が失敗パスを数えていないことの確認)', async () => {
    reposMock.mockResolvedValue([repo('r1')]);
    await useDeck.getState().refresh();
    expect(useDeck.getState().error).toBeNull();
    expect(useDeck.getState().repos.map((r) => r.id)).toEqual(['r1']);
  });
});

describe('useDeck のグループ', () => {
  const meta = (id: string, group: string | null = null, pinned = false) => ({
    id, pinned, archived: false, group,
  });
  const G1 = { id: 'g1', name: 'Work' };
  const G2 = { id: 'g2', name: 'OSS' };

  it('refresh は repos と groups を一緒に差し替える', async () => {
    reposMock.mockResolvedValue([{ ...repo('r1'), group: 'g1' }]);
    groupsMock.mockResolvedValue([G1]);
    await useDeck.getState().refresh();
    expect(useDeck.getState().groups).toEqual([G1]);
    expect(useDeck.getState().repos[0].group).toBe('g1');
  });

  it('groups の取得だけが失敗したときも、直前の一覧を保ったままエラーにする', async () => {
    useDeck.setState({ repos: [repo('r1')], groups: [G1] });
    reposMock.mockResolvedValue([repo('r2')]);
    groupsMock.mockRejectedValue(new Error('groups 失敗'));
    await useDeck.getState().refresh();
    // 片方だけ新しい状態にはしない
    expect(useDeck.getState().repos.map((r) => r.id)).toEqual(['r1']);
    expect(useDeck.getState().groups).toEqual([G1]);
    expect(useDeck.getState().error).toBe('groups 失敗');
  });

  it('groups だけが変わった取得も反映する (repos が同じでも「変化なし」と見なさない)', async () => {
    reposMock.mockResolvedValue([repo('r1')]);
    await useDeck.getState().refresh();
    groupsMock.mockResolvedValue([G1]);
    await useDeck.getState().refresh();
    expect(useDeck.getState().groups).toEqual([G1]);
  });

  it('reorderRepos は move を楽観的に反映し、同じ引数で API を呼ぶ', async () => {
    useDeck.setState({ repos: [repo('a'), repo('b')], groups: [G1] });
    const d = deferred<unknown>();
    reorderReposMock.mockReturnValue(d.promise);

    const pending = useDeck.getState().reorderRepos(['b', 'a'], { id: 'a', group: 'g1' });
    // 応答を待たずに画面が先に変わっている
    expect(useDeck.getState().repos.map((r) => [r.id, r.group])).toEqual([['b', undefined], ['a', 'g1']]);
    expect(reorderReposMock).toHaveBeenCalledWith(['b', 'a'], { id: 'a', group: 'g1' });

    d.resolve({ repos: [meta('b'), meta('a', 'g1')], groups: [G1] });
    await pending;
    expect(useDeck.getState().repos.map((r) => [r.id, r.group])).toEqual([['b', null], ['a', 'g1']]);
    expect(useDeck.getState().error).toBeNull();
  });

  it('reorderRepos が失敗したら、並びも所属も直前の状態へ戻す', async () => {
    const before = [repo('a'), repo('b')];
    useDeck.setState({ repos: before, groups: [G1] });
    reorderReposMock.mockRejectedValue(new Error('不明なグループです'));

    await useDeck.getState().reorderRepos(['b', 'a'], { id: 'a', group: 'g1' });
    expect(useDeck.getState().repos).toBe(before);
    expect(useDeck.getState().error).toBe('不明なグループです');
  });

  it('ピン留めへの移動を楽観更新すると、ピン留め欄 (配列の先頭側) へ移る', async () => {
    useDeck.setState({ repos: [{ ...repo('p'), pinned: true }, repo('a'), repo('b')], groups: [] });
    reorderReposMock.mockReturnValue(new Promise(() => {}));
    void useDeck.getState().reorderRepos(['b', 'p', 'a'], { id: 'b', pinned: true });
    expect(useDeck.getState().repos.map((r) => [r.id, r.pinned])).toEqual([['b', true], ['p', true], ['a', false]]);
  });

  it('createGroup はサーバーが採番したグループを返し、一覧へ反映する', async () => {
    useDeck.setState({ repos: [repo('a')], groups: [G1] });
    createGroupMock.mockResolvedValue({ repos: [meta('a')], groups: [G1, G2] });

    const created = await useDeck.getState().createGroup('OSS');
    expect(createGroupMock).toHaveBeenCalledWith('OSS');
    expect(created).toEqual(G2);
    expect(useDeck.getState().groups).toEqual([G1, G2]);
  });

  it('createGroup が弾かれたら null を返し、エラーを出して一覧は変えない', async () => {
    useDeck.setState({ repos: [repo('a')], groups: [G1] });
    createGroupMock.mockRejectedValue(new Error('同じ名前のグループが既にあります: Work'));

    expect(await useDeck.getState().createGroup('Work')).toBeNull();
    expect(useDeck.getState().groups).toEqual([G1]);
    expect(useDeck.getState().error).toBe('同じ名前のグループが既にあります: Work');
  });

  it('reorderGroups は楽観的に並べ替え、失敗したら戻す', async () => {
    const before = [G1, G2];
    useDeck.setState({ repos: [], groups: before });
    const d = deferred<unknown>();
    reorderGroupsMock.mockReturnValueOnce(d.promise);

    const pending = useDeck.getState().reorderGroups(['g2', 'g1']);
    expect(useDeck.getState().groups.map((g) => g.id)).toEqual(['g2', 'g1']);
    d.resolve({ repos: [], groups: [G2, G1] });
    await pending;
    expect(useDeck.getState().groups.map((g) => g.id)).toEqual(['g2', 'g1']);

    reorderGroupsMock.mockRejectedValueOnce(new Error('失敗'));
    await useDeck.getState().reorderGroups(['g1', 'g2']);
    expect(useDeck.getState().groups.map((g) => g.id)).toEqual(['g2', 'g1']);
    expect(useDeck.getState().error).toBe('失敗');
  });

  // 並び替えの前に始まったポーリングが後から返ってきても、落とした結果を踏み消さない。
  it('グループへ移動する前に始まったポーリングの結果は捨てる', async () => {
    useDeck.setState({ repos: [repo('a'), repo('b')], groups: [G1], loaded: true });
    const stale = deferred<unknown[]>();
    reposMock.mockReturnValueOnce(stale.promise);
    groupsMock.mockResolvedValue([G1]);
    reorderReposMock.mockResolvedValue({ repos: [meta('b'), meta('a', 'g1')], groups: [G1] });

    const poll = useDeck.getState().refresh({ reuseInFlight: true }); // 移動前に開始
    await useDeck.getState().reorderRepos(['b', 'a'], { id: 'a', group: 'g1' });
    stale.resolve([repo('a'), repo('b')]); // 移動前の並び・所属
    await poll;

    expect(useDeck.getState().repos.map((r) => [r.id, r.group])).toEqual([['b', null], ['a', 'g1']]);
  });
});
