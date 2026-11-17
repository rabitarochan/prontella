import { describe, expect, it } from 'vitest';
import { distinctRefs } from '../components/files/editorGroups';
import { sanitizeEditorState, tabKey, type OpenTabRef } from '../editorState';
import { fileRefOfKey, paneFileGroupId, paneFilesToGroups, paneSessionView } from './paneTabs';
import { recordSessionKinds } from './sessionKinds';

describe('fileRefOfKey', () => {
  it('ファイルタブのキーは参照に戻る (editorState.tabKey の逆)', () => {
    for (const ref of [
      { kind: 'editor', path: 'src/a.ts' },
      { kind: 'preview', path: 'docs/README.md' },
      // パスに ':' を含んでも、最初の接頭辞だけを外す
      { kind: 'editor', path: 'notes/2026:11:16.md' },
      { kind: 'editor', path: 'preview:odd-name.md' },
    ] satisfies OpenTabRef[]) {
      expect(fileRefOfKey(tabKey(ref.kind, ref.path))).toEqual(ref);
    }
  });

  it('セッション id はファイルではない', () => {
    for (const id of [
      'b1c2d3e4',
      '7f0e1c2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b',
      'sdk-123',
      'editor', // 接頭辞に ':' が無い
      'editor:', // パスが空
      'preview:',
      'diff:src/a.ts', // 知らない種類
      '',
    ]) {
      expect(fileRefOfKey(id)).toBeNull();
    }
  });
});

describe('paneSessionView', () => {
  // レジストリーはモジュール状態。このテスト専用の id で仕込む
  recordSessionKinds([
    { id: 'reg-pty', kind: 'pty' },
    { id: 'reg-sdk', kind: 'sdk' },
  ]);
  const live = new Map<string, { kind: 'pty' | 'sdk' }>([
    ['live-pty', { kind: 'pty' }],
    ['live-sdk', { kind: 'sdk' }],
    // 一覧とレジストリーが食い違うなら、一覧 (いま生きている値) が勝つ
    ['reg-sdk', { kind: 'pty' }],
  ]);
  const none = new Map<string, { kind: 'pty' | 'sdk' }>();

  it.each([
    // [id, 一覧, cliViews, 期待]
    ['live-sdk', live, [], 'chat'],
    ['live-sdk', live, ['live-sdk'], 'chat'], // SDK に CLI の印が付いていても chat
    ['live-pty', live, ['live-pty'], 'cli'],
    ['live-pty', live, [], 'term'],
    ['live-pty', live, ['other'], 'term'],
    ['reg-sdk', none, [], 'chat'], // 終了済み: レジストリーから
    ['reg-pty', none, ['reg-pty'], 'cli'],
    ['reg-pty', none, [], 'term'],
    ['reg-sdk', live, [], 'term'], // 一覧が勝つ
    ['unknown', none, ['unknown'], 'cli'], // 種類は不明でも、印があれば PTY
    ['unknown', none, [], null], // まだ決められない
    ['unknown', live, [], null],
  ] as const)('%s → %s', (id, sessions, cliViews, expected) => {
    expect(paneSessionView(id, sessions, cliViews)).toBe(expected);
  });
});

describe('paneFilesToGroups', () => {
  const refs: OpenTabRef[] = [
    { kind: 'editor', path: 'src/a.ts' },
    { kind: 'preview', path: 'README.md' },
    { kind: 'editor', path: 'README.md' },
  ];

  it('タブ 1 枚 = 1 グループ。グループ id はタブのキーから決まる', () => {
    const tree = paneFilesToGroups(refs);
    expect(tree.type).toBe('split');
    expect(distinctRefs(tree)).toEqual(refs);
    if (tree.type !== 'split') return;
    expect(tree.children.map((c) => c.id)).toEqual(refs.map((r) => paneFileGroupId(tabKey(r.kind, r.path))));
    expect(tree.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(100);
  });

  it('0 枚 / 1 枚でも有効な木になる', () => {
    expect(distinctRefs(paneFilesToGroups([]))).toEqual([]);
    const one = paneFilesToGroups([refs[0]]);
    expect(one.type).toBe('leaf');
    expect(distinctRefs(one)).toEqual([refs[0]]);
  });

  it('editorState の検証を通しても、タブ・未保存の編集・カーソル位置が残る', () => {
    const gid = paneFileGroupId('editor:src/a.ts');
    const doc = sanitizeEditorState({
      version: 2,
      leaves: {
        pane1: {
          groups: paneFilesToGroups(refs),
          activeGroupId: gid,
          viewStates: { [gid]: { 'src/a.ts': { cursor: 1 } }, 'not-a-group': { 'src/a.ts': {} } },
          drafts: { 'src/a.ts': { text: 'edited', baseHash: 'h' }, 'gone.ts': { text: 'x', baseHash: 'h' } },
        },
      },
    });
    const leaf = doc!.leaves.pane1;
    expect(distinctRefs(leaf.groups)).toEqual(refs);
    // viewState は実在するグループ id のものだけ残る = タブごとの id が保存を生き延びる
    expect(leaf.viewStates).toEqual({ [gid]: { 'src/a.ts': { cursor: 1 } } });
    expect(leaf.drafts).toEqual({ 'src/a.ts': { text: 'edited', baseHash: 'h' } });
  });

  it('0 枚の状態も検証を通る (空のグループ 1 つに戻る)', () => {
    const doc = sanitizeEditorState({
      version: 2,
      leaves: { pane1: { groups: paneFilesToGroups([]), activeGroupId: 'pf-empty', viewStates: {}, drafts: {} } },
    });
    expect(distinctRefs(doc!.leaves.pane1.groups)).toEqual([]);
  });
});
