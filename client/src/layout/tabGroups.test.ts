import { describe, expect, it } from 'vitest';
import type { SplitDir } from './splitTree';
import { createTabGroupOps, type TabGroupNodeOf, type TabGroupOf, type TabGroupSplitOf } from './tabGroups';
import { prunedSlots, sessionGroupsSlot, slotLeafId } from './sessionGroupsState';

// 汎用コアそのもののテスト。個々の操作の網羅は、このコアを具体化した 2 つのスイート
// (components/files/editorGroups.test.ts = T: OpenTabRef / layout/sessionGroups.test.ts =
// T: string) が担っている。ここでは「タブが何であるかを知らない」ことと、どちらの
// スイートも見ていない性質 (参照の同一性・コピーと移動の区別) だけを固定する。

interface Tab {
  kind: 'a' | 'b';
  name: string;
}
const keyOf = (t: Tab) => `${t.kind}:${t.name}`;
const ops = createTabGroupOps<Tab>(keyOf);
const tab = (kind: Tab['kind'], name: string): Tab => ({ kind, name });

function group(id: string, tabs: Tab[], activeKey?: string | null): TabGroupOf<Tab> {
  return {
    type: 'leaf',
    id,
    tabs,
    activeKey: activeKey === undefined ? (tabs.length ? keyOf(tabs[tabs.length - 1]) : null) : activeKey,
  };
}
function split(id: string, dir: SplitDir, children: TabGroupNodeOf<Tab>[]): TabGroupSplitOf<Tab> {
  return { type: 'split', id, dir, sizes: children.map(() => 100 / children.length), children };
}
const keysOf = (root: TabGroupNodeOf<Tab>, id: string) => ops.find(root, id)?.tabs.map(keyOf) ?? null;

describe('createTabGroupOps', () => {
  it('キーはタブの値から keyOf で引く (同名でも kind が違えば別タブ)', () => {
    const root = group('A', [tab('a', 'x'), tab('b', 'x')]);
    expect(ops.holders(root, 'a:x')).toEqual(['A']);
    const out = ops.close(root, 'A', 'a:x');
    expect(keysOf(out, 'A')).toEqual(['b:x']);
  });

  it('変化の無い操作は同じ参照を返す (呼び出し側が再描画を省ける)', () => {
    const root = group('A', [tab('a', 'x'), tab('a', 'y')], 'a:y');
    expect(ops.activate(root, 'A', 'a:y')).toBe(root); // 既にアクティブ
    expect(ops.activate(root, 'A', 'a:zzz')).toBe(root); // 持っていないキー
    expect(ops.insert(root, 'A', tab('a', 'y'))).toBe(root); // 既に持っていてアクティブ
    expect(ops.remove(root, 'A', 'a:zzz')).toBe(root);
    expect(ops.reorder(root, 'A', 'a:zzz', 0)).toBe(root);
    expect(ops.pruneEmpty(root)).toBe(root);
    expect(ops.move(root, 'A', 'a:x', 'GONE')).toBe(root);
  });

  it('pruneEmpty は落とすものが無ければ split の木でも同じ参照を返す', () => {
    const root = split('s', 'row', [group('A', [tab('a', 'x')]), group('B', [tab('a', 'y')])]);
    expect(ops.pruneEmpty(root)).toBe(root);
  });

  it('全グループが空なら先頭 1 つだけ残す', () => {
    const root = split('s', 'row', [group('A', []), group('B', [])]);
    const out = ops.pruneEmpty(root);
    expect(ops.all(out).map((g) => g.id)).toEqual(['A']);
  });

  it('insert: 既に持っているキーは増やさずアクティブにするだけ', () => {
    const root = group('A', [tab('a', 'x'), tab('a', 'y')], 'a:y');
    const out = ops.insert(root, 'A', tab('a', 'x'), 5);
    expect(keysOf(out, 'A')).toEqual(['a:x', 'a:y']);
    expect(ops.find(out, 'A')?.activeKey).toBe('a:x');
  });

  it('split: source を渡すと移動、渡さないとコピー', () => {
    const root = group('A', [tab('a', 'x'), tab('a', 'y')]);

    const moved = ops.split(root, 'A', 'row', false, tab('a', 'x'), { groupId: 'A' });
    expect(keysOf(moved.root, 'A')).toEqual(['a:y']);
    expect(keysOf(moved.root, moved.newGroupId!)).toEqual(['a:x']);
    expect(ops.holders(moved.root, 'a:x')).toEqual([moved.newGroupId]);

    const copied = ops.split(root, 'A', 'row', true, tab('a', 'x'));
    expect(keysOf(copied.root, 'A')).toEqual(['a:x', 'a:y']);
    expect(keysOf(copied.root, copied.newGroupId!)).toEqual(['a:x']);
    // before = true は左 (先頭) 側に入る
    expect(ops.all(copied.root).map((g) => g.id)).toEqual([copied.newGroupId, 'A']);
    expect(ops.holders(copied.root, 'a:x')).toEqual([copied.newGroupId, 'A']);
  });

  it('split: 移動で空になった移動元グループは畳まれる', () => {
    const root = split('s', 'row', [group('A', [tab('a', 'x')]), group('B', [tab('a', 'y')])]);
    const { root: out, newGroupId } = ops.split(root, 'B', 'column', false, tab('a', 'x'), { groupId: 'A' });
    expect(ops.all(out).map((g) => g.id)).toEqual(['B', newGroupId]);
  });

  it('split: 移動先が無ければ何もしない', () => {
    const root = group('A', [tab('a', 'x')]);
    expect(ops.split(root, 'GONE', 'row', false, tab('a', 'x'))).toEqual({ root, newGroupId: null });
  });

  it('move: 同じグループ内は並べ替え、index 省略なら何もしない', () => {
    const root = group('A', [tab('a', 'x'), tab('a', 'y'), tab('a', 'z')]);
    expect(keysOf(ops.move(root, 'A', 'a:x', 'A', 2), 'A')).toEqual(['a:y', 'a:z', 'a:x']);
    expect(ops.move(root, 'A', 'a:x', 'A')).toBe(root);
  });

  it('equalize は split の id を振り直し、グループの id は変えない', () => {
    const root = split('s', 'row', [group('A', [tab('a', 'x')]), group('B', [tab('a', 'y')])]);
    const out = ops.equalize(ops.setSizes(root, 's', [20, 80])) as TabGroupSplitOf<Tab>;
    expect(out.id).not.toBe('s');
    expect(out.sizes).toEqual([50, 50]);
    expect(ops.all(out).map((g) => g.id)).toEqual(['A', 'B']);
  });
});

describe('sessionGroupsState のスロット', () => {
  it('ターミナルは leafId そのまま (従来の保存データと同じキー)、他のビューは接尾辞つき', () => {
    expect(sessionGroupsSlot('ab12cd34')).toBe('ab12cd34');
    expect(sessionGroupsSlot('ab12cd34', 'chat')).toBe('ab12cd34:chat');
    expect(slotLeafId('ab12cd34')).toBe('ab12cd34');
    expect(slotLeafId('ab12cd34:chat')).toBe('ab12cd34');
  });

  it('prunedSlots: leaf が消えたら、そのビュー別スロットもまとめて落とす', () => {
    const leaves = { L1: 1, 'L1:chat': 2, 'L1:cli': 3, L2: 4, 'L2:chat': 5 };
    expect(prunedSlots(leaves, ['L1'])).toEqual({ L1: 1, 'L1:chat': 2, 'L1:cli': 3 });
    expect(prunedSlots(leaves, [])).toEqual({});
  });

  it('prunedSlots: 落とすものが無ければ同じ参照 (書き戻しを省く)', () => {
    const leaves = { L1: 1, 'L1:chat': 2 };
    expect(prunedSlots(leaves, ['L1', 'L9'])).toBe(leaves);
  });
});
