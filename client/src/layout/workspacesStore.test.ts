// ワークスペースのストア: 保存と復元、以前の版の保存データの引き継ぎ、セッション一覧との
// 突き合わせ。文書の規則そのものは workspaces.test.ts / legacyLayout.test.ts。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalSession } from '../types';
import { leaves, type TileNode } from './tileTree';
import { activeWorkspace, focusedOwner, type WorkspacesDoc } from './workspaces';

const { storage, writes } = vi.hoisted(() => ({ storage: new Map<string, string>(), writes: [] as string[] }));

vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    writes.push(key);
    storage.set(key, value);
  },
  removeItem: (key: string) => void storage.delete(key),
});

const A = { repoId: 'r1', root: 'C:/wt/a' };
const B = { repoId: 'r1', root: 'C:/wt/b' };
const C = { repoId: 'r2', root: 'C:/wt/c' };

/** 以前の版の、worktree ごとのタイルの並び (タイルは持ち主を持たない)。 */
const oldLeaf = (id: string, view: string, sessions: string[] = []) => ({
  type: 'leaf',
  id,
  view,
  sessions,
  activeSession: sessions[0] ?? null,
});
const oldDefault = (prefix: string, termSessions: string[] = []) => ({
  version: 2,
  root: {
    type: 'split',
    id: `${prefix}-s`,
    dir: 'column',
    sizes: [62, 38],
    children: [oldLeaf(`${prefix}-files`, 'files'), oldLeaf(`${prefix}-term`, 'term', termSessions)],
  },
});
const setOld = (root: string, layout: unknown) => storage.set(`prontella.tileLayout.${root}`, JSON.stringify(layout));
const setSelected = (owner: { repoId: string; root: string } | null) =>
  storage.set('prontella.selected', JSON.stringify(owner && { repoId: owner.repoId, worktreePath: owner.root }));

/** そのタイル id の保存スライスに、開いているファイルタブを 1 枚入れる。 */
function setFileTab(root: string, leafId: string, path: string) {
  const key = `prontella.editorState.${root}`;
  const doc = JSON.parse(storage.get(key) ?? '{"version":2,"leaves":{}}');
  doc.leaves[leafId] = {
    groups: { type: 'leaf', id: `${leafId}-g`, tabs: [{ kind: 'editor', path }], activeKey: `editor:${path}` },
    activeGroupId: `${leafId}-g`,
    viewStates: {},
    drafts: {},
  };
  storage.set(key, JSON.stringify(doc));
}

const session = (id: string, cwd: string, kind: 'pty' | 'sdk' = 'pty') =>
  ({ id, cwd, kind, title: id, status: 'shell' }) as unknown as TerminalSession;

/** モジュールを読み直す (読み込み時に保存データを 1 回だけ復元するので)。 */
async function fresh() {
  vi.resetModules();
  return import('./workspacesStore');
}

const name = (root: string) => root.replace('C:/wt/', '');
function shape(node: TileNode | null): string {
  if (!node) return '∅';
  if (node.type === 'leaf') return name(node.root);
  const inner = node.children.map(shape).join(' ');
  return node.dir === 'row' ? `[${inner}]` : `{${inner}}`;
}
const view = (doc: WorkspacesDoc) => ({
  tabs: doc.workspaces.map((w) => `${w.id === doc.activeId ? '*' : ''}${w.name}:${shape(w.root)}`),
  focus: focusedOwner(doc) ? name(focusedOwner(doc)!.root) : null,
  shown: doc.shown,
});
/** セッションの居場所 (`worktree` = 本体 / `worktree:側` = ペイン)。 */
const where = (doc: WorkspacesDoc, id: string) =>
  doc.workspaces.flatMap((w) =>
    leaves(w.root).flatMap((l) => [
      ...(l.sessions.includes(id) ? [`${w.name}:${name(l.root)}`] : []),
      ...(['right', 'bottom'] as const)
        .filter((side) => l.panes[side].sessions.includes(id))
        .map((side) => `${w.name}:${name(l.root)}:${side}`),
    ]),
  );
const saved = () => JSON.parse(storage.get('prontella.workspaces')!) as WorkspacesDoc;

beforeEach(() => {
  storage.clear();
  writes.length = 0;
});

describe('最初の読み込み', () => {
  it('何も保存されていなければ、空のワークスペースが 1 つでデッキを出す', async () => {
    const store = await fresh();
    expect(view(store.getDoc())).toEqual({ tabs: ['*1:∅'], focus: null, shown: false });
  });

  it('保存した文書を、そのまま戻す', async () => {
    const first = await fresh();
    first.openWorktreeTile(A);
    first.createWorkspace();
    first.openWorktreeTile(C);
    const before = first.getDoc();

    const second = await fresh();
    expect(second.getDoc()).toEqual(before);
    expect(view(second.getDoc())).toEqual({ tabs: ['1:a', '*2:c'], focus: 'c', shown: true });
  });

  it('保存した文書が壊れていたら、以前の版のデータ (無ければ空) から作り直す', async () => {
    storage.set('prontella.workspaces', '{not json');
    setSelected(A);
    const store = await fresh();
    expect(view(store.getDoc())).toEqual({ tabs: ['*1:a'], focus: 'a', shown: true });
  });
});

describe('以前の版の保存データ (選択が 1 つ、タイルの並びは worktree ごと) からの引き継ぎ', () => {
  it('既定の並び (ファイル上 / ターミナル下) は、タイル 1 枚 + 下ペインにターミナルになる', async () => {
    setSelected(A);
    setOld(A.root, oldDefault('a', ['s1', 's2']));
    const store = await fresh();
    const doc = store.getDoc();
    expect(view(doc)).toEqual({ tabs: ['*1:a'], focus: 'a', shown: true });
    const [tile] = leaves(activeWorkspace(doc).root);
    // 残るのはファイルのタイル。id が同じなので、その id で保存してあるファイルタブが付いてくる
    expect(tile).toMatchObject({ id: 'a-files', view: 'files', ...A });
    expect(tile.panes.bottom).toMatchObject({ open: true, sessions: ['s1', 's2'] });
    // 古いデータは消え、新しい文書が保存されている
    expect(storage.has('prontella.selected')).toBe(false);
    expect(storage.has(`prontella.tileLayout.${A.root}`)).toBe(false);
    expect(saved()).toEqual(doc);
  });

  it('ファイルタブを持つターミナルのタイルは畳まずに残す (開いているファイルを失わせない)', async () => {
    setSelected(A);
    setOld(A.root, oldDefault('a', ['s1']));
    setFileTab(A.root, 'a-term', 'notes.md');
    const store = await fresh();
    const tiles = leaves(activeWorkspace(store.getDoc()).root);
    expect(tiles.map((l) => l.id)).toEqual(['a-files', 'a-term']);
    expect(tiles[1].sessions).toEqual(['s1']);
  });

  it('デッキへ戻った状態 (選択 null) で終えていたら、デッキで始まる', async () => {
    setSelected(null);
    setOld(A.root, oldDefault('a'));
    const store = await fresh();
    expect(view(store.getDoc())).toEqual({ tabs: ['*1:∅'], focus: null, shown: false });
    // 選択していなかった worktree の古い並びは、開くときまで残しておく
    expect(storage.has(`prontella.tileLayout.${A.root}`)).toBe(true);
  });

  it('並べて開いていた worktree (試作版の保存データ) は、木の順に並ぶ', async () => {
    setSelected(B);
    storage.set(
      'prontella.workspace',
      JSON.stringify({
        type: 'split',
        id: 'v',
        dir: 'row',
        sizes: [50, 50],
        children: [
          { type: 'leaf', id: 'v1', repoId: A.repoId, worktreePath: A.root },
          { type: 'leaf', id: 'v2', repoId: B.repoId, worktreePath: B.root },
        ],
      }),
    );
    const store = await fresh();
    expect(view(store.getDoc())).toEqual({ tabs: ['*1:[a b]'], focus: 'b', shown: true });
    expect(storage.has('prontella.workspace')).toBe(false);
  });

  it('同じセッションや id が複数の worktree の古い並びにあっても、文書の中で重ならない', async () => {
    setSelected(B);
    storage.set(
      'prontella.workspace',
      JSON.stringify({
        type: 'split',
        id: 'v',
        dir: 'row',
        sizes: [50, 50],
        children: [
          { type: 'leaf', id: 'v1', repoId: A.repoId, worktreePath: A.root },
          { type: 'leaf', id: 'v2', repoId: B.repoId, worktreePath: B.root },
        ],
      }),
    );
    // 両方の並びが同じ id と同じセッションを持っている (壊れたデータ)
    setOld(A.root, oldDefault('same', ['s1']));
    setOld(B.root, oldDefault('same', ['s1']));
    const store = await fresh();
    const doc = store.getDoc();
    const ids = doc.workspaces.flatMap((w) => leaves(w.root).flatMap((l) => [l.id, l.panes.right.id, l.panes.bottom.id]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(where(doc, 's1')).toHaveLength(1);
  });
});

describe('worktree を初めて開くときの引き継ぎ', () => {
  it('古い並びがあれば、新しいタイルの代わりにそれを取り込み、古いデータを消す', async () => {
    setOld(B.root, oldDefault('b', ['s9']));
    const store = await fresh();
    store.openWorktreeTile(A);
    store.openWorktreeTile(B);
    const doc = store.getDoc();
    expect(view(doc)).toEqual({ tabs: ['*1:[a b]'], focus: 'b', shown: true });
    expect(where(doc, 's9')).toEqual(['1:b:bottom']);
    expect(storage.has(`prontella.tileLayout.${B.root}`)).toBe(false);
  });

  it('ドラッグして落としたときも同じ', async () => {
    setOld(B.root, oldDefault('b', ['s9']));
    const store = await fresh();
    store.openWorktreeTile(A);
    const doc = store.getDoc();
    store.dropWorktreeTile(doc.activeId, B, leaves(activeWorkspace(doc).root)[0].id, 'bottom');
    expect(view(store.getDoc()).tabs).toEqual(['*1:{a b}']);
    expect(where(store.getDoc(), 's9')).toEqual(['1:b:bottom']);
    expect(storage.has(`prontella.tileLayout.${B.root}`)).toBe(false);
  });

  it('タイルが無くペインだけが残っていた古いデータ (試作版) は、タイルを 1 枚立ててペインを引き継ぐ', async () => {
    // worktree に 1 組だったペイン。id がそのままなら、その id で保存してあるファイルタブと
    // 未保存の編集が付いてくる (id が変わると持ち主を失って消える)
    setOld(A.root, {
      version: 2,
      root: null,
      panes: {
        right: { id: 'old-right', open: true, size: 444, sessions: ['s1'], cliViews: [] },
        bottom: { id: 'old-bottom', open: false, size: 300, sessions: [], cliViews: [] },
      },
    });
    const store = await fresh();
    store.openWorktreeTile(A);
    const tiles = leaves(activeWorkspace(store.getDoc()).root);
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ view: 'files', ...A });
    expect(tiles[0].panes.right).toMatchObject({ id: 'old-right', open: true, size: 444, sessions: ['s1'] });
    expect(tiles[0].panes.bottom.id).toBe('old-bottom');
  });

  it('取り込むのは 1 回だけ。タイルを全部閉じて開き直しても、古い並びは戻らない', async () => {
    setOld(A.root, {
      version: 2,
      root: {
        type: 'split',
        id: 's',
        dir: 'row',
        sizes: [50, 50],
        children: [oldLeaf('a-files', 'files'), oldLeaf('a-git', 'git')],
      },
    });
    const store = await fresh();
    store.openWorktreeTile(A);
    expect(view(store.getDoc()).tabs).toEqual(['*1:[a a]']);
    store.closeTilesWhere((leaf) => leaf.root === A.root);
    expect(view(store.getDoc()).tabs).toEqual(['*1:∅']);
    store.openWorktreeTile(A);
    expect(view(store.getDoc()).tabs).toEqual(['*1:a']);
  });
});

describe('画面から外したタイルを取っておく (ワークスペースを閉じる / repo をアーカイブ・外す)', () => {
  const parkedOf = (root: string) => JSON.parse(storage.get(`prontella.tileLayout.${root}`) ?? 'null');
  const tileIds = (doc: WorkspacesDoc) => doc.workspaces.map((w) => leaves(w.root).map((l) => l.id));

  it('ワークスペースを閉じても、同じ worktree を開けば同じタイルが戻る (id がそのまま = 中身も戻る)', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    const [tile] = leaves(activeWorkspace(store.getDoc()).root);
    store.reconcileSessions([session('s1', A.root)]);
    store.createWorkspace();

    store.closeWorkspace(first);
    expect(view(store.getDoc()).tabs).toEqual(['*2:∅']);
    expect(parkedOf(A.root)).toMatchObject({ parked: true });
    // 取っておいたタイルの id は、保存スライスを捨てない側 (WorkspaceArea) に伝わる
    expect(store.savedSliceIds(A.root)).toEqual([tile.id, tile.panes.right.id, tile.panes.bottom.id]);

    store.openWorktreeTile(A);
    const [back] = leaves(activeWorkspace(store.getDoc()).root);
    expect(back.id).toBe(tile.id);
    expect(back.panes.right.id).toBe(tile.panes.right.id);
    expect(back.sessions).toEqual(['s1']);
    expect(parkedOf(A.root)).toBeNull();
    expect(store.savedSliceIds(A.root)).toEqual([]);
  });

  it('repo を外して登録し直すと repo の id が変わるが、パスが同じならタイルは戻り、id は新しいほうに揃う', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const [tile] = leaves(activeWorkspace(store.getDoc()).root);
    store.parkTilesWhere((leaf) => leaf.repoId === A.repoId);
    expect(view(store.getDoc()).tabs).toEqual(['*1:∅']);
    store.openWorktreeTile({ repoId: 'r1-again', root: A.root });
    const [back] = leaves(activeWorkspace(store.getDoc()).root);
    expect(back).toMatchObject({ id: tile.id, repoId: 'r1-again', root: A.root });
  });

  it('取っておいた間に終わったセッションは、戻すときに落とす', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.reconcileSessions([session('s1', A.root), session('s2', A.root)]);
    store.parkTilesWhere((leaf) => leaf.root === A.root);
    store.reconcileSessions([session('s2', A.root)]); // s1 が終わった
    store.openWorktreeTile(A);
    expect(leaves(activeWorkspace(store.getDoc()).root)[0].sessions).toEqual(['s2']);
  });

  it('同じ worktree のタイルがほかに残っていても、取っておいたタイルは次に並べるときに戻る', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    const parkedId = leaves(activeWorkspace(store.getDoc()).root)[0].id;
    store.createWorkspace();
    store.openWorktreeTile(A);
    const second = store.getDoc().activeId;
    const stayingId = leaves(activeWorkspace(store.getDoc()).root)[0].id;
    store.closeWorkspace(first);
    // クリックは、表示中のワークスペースに既にあるタイルへフォーカスするだけ (取り置きは使わない)
    store.openWorktreeTile(A);
    expect(tileIds(store.getDoc())).toEqual([[stayingId]]);
    expect(parkedOf(A.root)).not.toBeNull();
    // ドラッグして落とす = 新しく並べる → 取っておいたタイルが入る
    store.dropWorktreeTile(second, A, stayingId, 'right');
    expect(tileIds(store.getDoc())).toEqual([[stayingId, parkedId]]);
    expect(parkedOf(A.root)).toBeNull();
  });

  it('続けて閉じると、取り置きは足し合わされる', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    const x = leaves(activeWorkspace(store.getDoc()).root)[0].id;
    store.createWorkspace();
    store.openWorktreeTile(A);
    const second = store.getDoc().activeId;
    const y = leaves(activeWorkspace(store.getDoc()).root)[0].id;
    store.createWorkspace();
    store.closeWorkspace(first);
    store.closeWorkspace(second);
    store.openWorktreeTile(A);
    expect(tileIds(store.getDoc())).toEqual([[x, y]]);
  });

  it('取っておいたタイルが持っていたセッションを別のタイルが引き取っていたら、戻したとき二重にならない', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    store.createWorkspace();
    store.openWorktreeTile(A);
    store.reconcileSessions([session('s1', A.root)]); // 表示中 (2) のタイルが持つ
    const second = store.getDoc().activeId;
    store.switchWorkspace(first);
    store.closeWorkspace(second); // s1 を持ったタイルを取っておく → s1 は 1 のタイルが引き取る
    expect(where(store.getDoc(), 's1')).toEqual(['1:a']);
    const doc = store.getDoc();
    store.dropWorktreeTile(doc.activeId, A, leaves(activeWorkspace(doc).root)[0].id, 'right');
    expect(where(store.getDoc(), 's1')).toEqual(['1:a']);
    expect(leaves(activeWorkspace(store.getDoc()).root)).toHaveLength(2);
  });

  it('タイルを閉じて捨てる操作 (worktree の削除) は、取っておかない', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.closeTilesWhere((leaf) => leaf.root === A.root);
    expect(parkedOf(A.root)).toBeNull();
    store.openWorktreeTile(A);
    expect(leaves(activeWorkspace(store.getDoc()).root)).toHaveLength(1);
  });

  it('読めない保存データは、その worktree を開くときに消す (残り続けない)', async () => {
    storage.set(`prontella.tileLayout.${A.root}`, '{not json');
    storage.set(`prontella.tileLayout.${B.root}`, JSON.stringify({ version: 2, root: null }));
    storage.set(`prontella.tileLayout.${C.root}`, JSON.stringify({ version: 3, root: oldLeaf('x', 'files') }));
    const store = await fresh();
    for (const owner of [A, B, C]) {
      store.openWorktreeTile(owner);
      expect(storage.has(`prontella.tileLayout.${owner.root}`)).toBe(false);
    }
    expect(view(store.getDoc()).tabs).toEqual(['*1:[a b c]']);
  });
});

describe('セッション一覧との突き合わせ', () => {
  it('最初の突き合わせでセッションが全部落ちて空になったペインは、閉じる', async () => {
    setSelected(A);
    setOld(A.root, oldDefault('a', ['dead1', 'dead2'])); // 引き継ぐと、下ペインに開いたターミナルになる
    const store = await fresh();
    expect(leaves(activeWorkspace(store.getDoc()).root)[0].panes.bottom).toMatchObject({ open: true });
    store.reconcileSessions([]);
    expect(leaves(activeWorkspace(store.getDoc()).root)[0].panes.bottom).toMatchObject({ open: false, sessions: [] });
  });

  it('空になっても、ファイルタブが置いてあるペインは閉じない。もともと空で開いてあったペインも触らない', async () => {
    setSelected(A);
    setOld(A.root, {
      version: 2,
      root: {
        ...oldLeaf('a-files', 'files'),
        panes: {
          right: { id: 'a-right', open: true, size: 300, sessions: [], cliViews: [] }, // もともと空
          bottom: { id: 'a-bottom', open: true, size: 200, sessions: ['dead'], cliViews: [] },
        },
      },
    });
    setFileTab(A.root, 'a-bottom', 'notes.md');
    const store = await fresh();
    store.reconcileSessions([]);
    const [tile] = leaves(activeWorkspace(store.getDoc()).root);
    expect(tile.panes.bottom).toMatchObject({ open: true, sessions: [] });
    expect(tile.panes.right.open).toBe(true);
  });

  it('同じ worktree のタイルへ入れる。パスの表記 (区切り文字・大文字小文字) が違っても同じ worktree', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.openWorktreeTile(C);
    store.reconcileSessions([session('s1', 'c:\\WT\\a\\'), session('s2', 'C:/wt/c'), session('s3', 'C:/wt/zzz')]);
    const doc = store.getDoc();
    expect(where(doc, 's1')).toEqual(['1:a']);
    expect(where(doc, 's2')).toEqual(['1:c']);
    expect(where(doc, 's3')).toEqual([]);
  });

  it('タイルが無い worktree のセッションは待たせておき、その worktree を開いた瞬間に入れる', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.reconcileSessions([session('s1', B.root)]);
    expect(where(store.getDoc(), 's1')).toEqual([]);
    store.openWorktreeTile(B); // 次の一覧の更新を待たない
    expect(where(store.getDoc(), 's1')).toEqual(['1:b']);
  });

  it('エージェントのセッションは、その worktree のエージェントビューのタイルにだけ入る (入れ直しで拾える)', async () => {
    const store = await fresh();
    store.openWorktreeTile(A); // ファイルのビュー
    store.reconcileSessions([session('chat1', A.root, 'sdk')]);
    expect(where(store.getDoc(), 'chat1')).toEqual([]);
    // タイルをエージェントのビューにしてから入れ直す (useWorkspaceTiles の setView がやること)
    const doc = store.getDoc();
    const tile = leaves(activeWorkspace(doc).root)[0];
    store.applyDoc((d) => ({
      ...d,
      workspaces: d.workspaces.map((w) => (w.id === d.activeId ? { ...w, root: { ...tile, view: 'chat' } } : w)),
    }));
    store.adoptPending();
    expect(where(store.getDoc(), 'chat1')).toEqual(['1:a']);
  });

  it('もう生きていないセッションを落とすのは、読み込んでから最初の 1 回だけ', async () => {
    setSelected(A);
    setOld(A.root, oldDefault('a', ['dead', 'live']));
    const store = await fresh();
    store.reconcileSessions([session('live', A.root)]);
    expect(where(store.getDoc(), 'dead')).toEqual([]);
    expect(where(store.getDoc(), 'live')).toEqual(['1:a:bottom']);
    // 開いている間に終わったセッションは、タブを残す (最後の出力が読めるように)
    store.reconcileSessions([]);
    expect(where(store.getDoc(), 'live')).toEqual(['1:a:bottom']);
  });

  it('セッションを作っている間は、その worktree の養子縁組を止める (作った側が名乗る前に、別の場所へ入れない)', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.openWorktreeTile(C);
    const release = store.holdAdoption('c:\\WT\\a\\'); // パスの表記が違っても同じ worktree
    // 作成の応答より先に、一覧の更新が届く
    store.reconcileSessions([session('new', A.root), session('other', C.root)]);
    expect(where(store.getDoc(), 'new')).toEqual([]); // まだ誰のものでもない
    expect(where(store.getDoc(), 'other')).toEqual(['1:c']); // 別の worktree は止めない
    store.adoptPending();
    expect(where(store.getDoc(), 'new')).toEqual([]); // 入れ直しでも入らない
    // 作った側が名乗る (ここでは右ペイン)
    const doc = store.getDoc();
    const tile = leaves(activeWorkspace(doc).root).find((l) => l.root === A.root)!;
    const { claimSession } = await import('./workspaces');
    store.applyDoc((d) => claimSession(d, d.activeId, 'new', { leafId: tile.id, pane: 'right' }));
    release();
    expect(where(store.getDoc(), 'new')).toEqual(['1:a:right']); // 再開しても動かない
  });

  it('養子縁組を再開したとき、待たせていたぶん (その間に外から作られたもの) を入れる。重ねて止めたら、全部が終わるまで待つ', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.holdAdoption(A.root);
    const second = store.holdAdoption(A.root);
    store.reconcileSessions([session('outside', A.root)]);
    first();
    first(); // 何度呼んでも 1 回ぶん
    expect(where(store.getDoc(), 'outside')).toEqual([]); // もう 1 つが作成中
    second();
    expect(where(store.getDoc(), 'outside')).toEqual(['1:a']);
  });

  it('フォーカスのあるタイルをファイルのパネルにする (ファイル検索の入口)。ほかのタイルは触らない', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.openWorktreeTile(C);
    const views = () => leaves(activeWorkspace(store.getDoc()).root).map((l) => `${name(l.root)}:${l.view}`);
    store.applyDoc((d) => ({
      ...d,
      workspaces: d.workspaces.map((w) => {
        if (w.id !== d.activeId || w.root?.type !== 'split') return w;
        return { ...w, root: { ...w.root, children: w.root.children.map((c) => ({ ...c, view: 'git' }) as TileNode) } };
      }),
    }));
    expect(views()).toEqual(['a:git', 'c:git']);
    store.showFilesInFocusedTile(); // フォーカスは最後に開いた c
    expect(views()).toEqual(['a:git', 'c:files']);
    const before = store.getDoc();
    store.showFilesInFocusedTile();
    expect(store.getDoc()).toBe(before); // 既にファイルのパネルなら何もしない
  });

  it('ワークスペースを閉じても、そこにあったセッションは同じ worktree のタイルへ移る', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    store.createWorkspace();
    store.openWorktreeTile(A);
    const second = store.getDoc().activeId;
    store.reconcileSessions([session('s1', A.root)]);
    expect(where(store.getDoc(), 's1')).toEqual(['2:a']); // 表示中のワークスペースが先
    store.closeWorkspace(second);
    expect(store.getDoc().activeId).toBe(first);
    expect(where(store.getDoc(), 's1')).toEqual(['1:a']);
  });
});

describe('一覧のクリックを「切り替え」にしているとき', () => {
  it('worktree ごとの画面へ切り替える。並べる操作 (空のワークスペースへ落とす) は、設定に関係なく並べる', async () => {
    storage.set('prontella.worktreeClick', 'switch');
    const store = await fresh();
    store.openWorktreeTile(A, 'r1 / a');
    store.openWorktreeTile(B, 'r1 / b');
    expect(view(store.getDoc())).toEqual({ tabs: ['r1 / a:a', '*r1 / b:b'], focus: 'b', shown: true });
    store.openWorktreeTile(A, 'r1 / a');
    expect(view(store.getDoc()).tabs).toEqual(['*r1 / a:a', 'r1 / b:b']);
    store.arrangeWorktreeTile(C);
    expect(view(store.getDoc()).tabs).toEqual(['*r1 / a:[a c]', 'r1 / b:b']);
  });

  it('閉じたワークスペースのタイルは、切り替えで開き直しても戻る', async () => {
    storage.set('prontella.worktreeClick', 'switch');
    const store = await fresh();
    store.openWorktreeTile(A, 'r1 / a');
    const first = store.getDoc().activeId;
    const tileId = leaves(activeWorkspace(store.getDoc()).root)[0].id;
    store.openWorktreeTile(B, 'r1 / b');
    store.closeWorkspace(first);
    expect(view(store.getDoc()).tabs).toEqual(['*r1 / b:b']);
    store.openWorktreeTile(A, 'r1 / a');
    expect(leaves(activeWorkspace(store.getDoc()).root).map((l) => l.id)).toEqual([tileId]);
  });

  it('設定していなければ、表示中のワークスペースに並べる', async () => {
    const store = await fresh();
    store.openWorktreeTile(A, 'r1 / a');
    store.openWorktreeTile(B, 'r1 / b');
    expect(view(store.getDoc()).tabs).toEqual(['*1:[a b]']);
  });
});

describe('その場所へ移る (通知・ベル・タイムラインからのジャンプ)', () => {
  it('セッションを持っているタイルへ、ワークスペースをまたいで移る', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.reconcileSessions([session('s1', A.root)]);
    store.createWorkspace();
    store.openWorktreeTile(C);
    expect(view(store.getDoc())).toMatchObject({ tabs: ['1:a', '*2:c'], focus: 'c' });
    store.revealInWorkspace(A, 's1');
    expect(view(store.getDoc())).toMatchObject({ tabs: ['*1:a', '2:c'], focus: 'a' });
    const [tile] = leaves(activeWorkspace(store.getDoc()).root);
    expect(tile).toMatchObject({ activeSession: 's1', view: 'term' });
  });

  it('誰も持っていないセッション / セッションの指定なしなら、その worktree のタイルへ。無ければ並べる', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.createWorkspace();
    store.revealInWorkspace(A, 'nobody');
    expect(view(store.getDoc())).toMatchObject({ tabs: ['*1:a', '2:∅'], focus: 'a' });
    store.revealInWorkspace(C);
    expect(view(store.getDoc())).toMatchObject({ tabs: ['*1:[a c]', '2:∅'], focus: 'c' });
  });

  it('閉じたワークスペースにあったエージェントのセッションへ移ると、取っておいたタイルが戻って、そこで見える', async () => {
    const store = await fresh();
    const kinds = await import('./sessionKinds');
    kinds.recordSessionKinds([{ id: 'chat1', kind: 'sdk' }]);
    store.openWorktreeTile(A);
    const first = store.getDoc().activeId;
    // タイルをエージェントのビューにして、セッションを持たせる
    const tile = leaves(activeWorkspace(store.getDoc()).root)[0];
    store.applyDoc((d) => ({
      ...d,
      workspaces: d.workspaces.map((w) => (w.id === first ? { ...w, root: { ...tile, view: 'chat' } } : w)),
    }));
    store.reconcileSessions([session('chat1', A.root, 'sdk')]);
    expect(where(store.getDoc(), 'chat1')).toEqual(['1:a']);
    store.createWorkspace();
    store.closeWorkspace(first);
    expect(where(store.getDoc(), 'chat1')).toEqual([]);

    store.revealInWorkspace(A, 'chat1');
    const [back] = leaves(activeWorkspace(store.getDoc()).root);
    expect(back).toMatchObject({ id: tile.id, view: 'chat', activeSession: 'chat1' });
    expect(view(store.getDoc())).toMatchObject({ tabs: ['*2:a'], focus: 'a', shown: true });
  });

  it('誰も持っていないエージェントのセッションへ移ると、見にきたタイルが持って、エージェントのビューで見せる', async () => {
    const store = await fresh();
    const kinds = await import('./sessionKinds');
    kinds.recordSessionKinds([{ id: 'chat1', kind: 'sdk' }]);
    store.openWorktreeTile(A); // ファイルのビュー。エージェントのセッションの受け皿が無い
    store.reconcileSessions([session('chat1', A.root, 'sdk')]);
    expect(where(store.getDoc(), 'chat1')).toEqual([]);
    store.revealInWorkspace(A, 'chat1');
    expect(leaves(activeWorkspace(store.getDoc()).root)[0]).toMatchObject({
      view: 'chat',
      sessions: ['chat1'],
      activeSession: 'chat1',
    });
    // 別の worktree のセッションを、見にきたタイルへ入れたりはしない
    store.reconcileSessions([session('chat1', A.root, 'sdk'), session('other', C.root, 'sdk')]);
    store.revealInWorkspace(A, 'other');
    expect(where(store.getDoc(), 'other')).toEqual([]);
  });

  it('移ったら、キーボードの入力先も移すよう頼む (タイルの中を直接押したときとは違い、ブラウザーは移してくれない)', async () => {
    const store = await fresh();
    const before = store.useWorkspaces.getState().focusRequest;
    store.openWorktreeTile(A);
    store.revealInWorkspace(A);
    store.switchWorkspace(store.getDoc().activeId);
    expect(store.useWorkspaces.getState().focusRequest).toBe(before + 3);
  });
});

describe('表示と保存', () => {
  it('ワークスペースを離れても中身は残り、通知の抑制は「表示中のワークスペースにタイルがあるか」で決まる', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    store.createWorkspace();
    store.openWorktreeTile(C);
    expect(store.isWorktreeOnScreen('c:\\wt\\C')).toBe(true);
    expect(store.isWorktreeOnScreen(A.root)).toBe(false); // 裏のワークスペースにしか無い
    store.leaveWorkspaces();
    expect(store.isWorktreeOnScreen(C.root)).toBe(false);
    expect(store.getFocusedOwner()).toBeNull();
    expect(view(store.getDoc())).toMatchObject({ tabs: ['1:a', '*2:c'], shown: false });
  });

  it('書き換えのたびに保存し、何も変わらない操作では保存しない', async () => {
    const store = await fresh();
    store.openWorktreeTile(A);
    expect(saved()).toEqual(store.getDoc());
    writes.length = 0;
    store.openWorktreeTile(A); // 既にフォーカスがある
    store.reconcileSessions([]);
    store.closeTilesWhere(() => false);
    expect(writes).toEqual([]);
  });
});
