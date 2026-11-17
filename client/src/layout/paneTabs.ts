// 右ペイン / 下ペインのタブ列は種類が混ざる (ターミナル / エージェント / CLI チャット /
// ファイル)。その「キーから種類を決める」規則と、ファイルタブの保存形式をここに置く。
// React を含まない純関数 (描く側は components/panes/)。

import type { GroupNode } from '../components/files/editorGroups';
import { refKey, type OpenTabRef, type TabKind } from '../editorState';
import { knownSessionKind } from './sessionKinds';
import { equalSizes } from './splitTree';

const FILE_KINDS: readonly TabKind[] = ['editor', 'preview'];

/**
 * ペインのタブのキーがファイルタブなら、その参照を返す。ファイルタブのキーは
 * FilesTab と同じ `editor:<path>` / `preview:<path>` (editorState.tabKey)。それ以外の
 * キーはセッション id — サーバーが振る id はこの接頭辞を持たない。
 */
export function fileRefOfKey(key: string): OpenTabRef | null {
  for (const kind of FILE_KINDS) {
    const prefix = `${kind}:`;
    if (key.startsWith(prefix) && key.length > prefix.length) {
      return { kind, path: key.slice(prefix.length) };
    }
  }
  return null;
}

/** ペインでのセッションの見せ方: TUI / エージェントのチャット / CLI の Claude をチャット画面で。 */
export type PaneSessionView = 'term' | 'chat' | 'cli';

/**
 * ペインが持つセッションを、どの画面で見せるか。
 *
 * 種類 (pty / sdk) の出どころは、生きていれば一覧の値、終了済みならレジストリー
 * (このページで一度でも生きているのを見た id)。CLI チャットで見せる PTY はペインが
 * 印 (`cliViews`) を持っているので、種類が分からなくても決まる。
 *
 * | 一覧 / レジストリー | cliViews | 見せ方 |
 * |---------------------|----------|--------|
 * | sdk                 | —        | chat   |
 * | pty                 | あり     | cli    |
 * | pty                 | なし     | term   |
 * | 不明                | あり     | cli (印が付くのは PTY だけ) |
 * | 不明                | なし     | null — まだ決められない。中身は描かずタブだけ出す |
 *
 * 最後の行は、ページを読み込んだ直後 (一覧が届く前) の全セッションと、ページを閉じて
 * いる間に終了したセッション。前者は一覧が届けば決まり、後者は workspacesStore の
 * pruneSessions がペインから落とす。'term' に倒すと、エージェントのセッションへ
 * ターミナルとして繋ぎに行ってしまう (sessionKinds.partitionSessions と同じ理由)。
 */
export function paneSessionView(
  id: string,
  live: ReadonlyMap<string, { kind: 'pty' | 'sdk' }>,
  cliViews: readonly string[],
): PaneSessionView | null {
  const kind = live.get(id)?.kind ?? knownSessionKind(id);
  if (kind === 'sdk') return 'chat';
  if (cliViews.includes(id)) return 'cli';
  return kind === 'pty' ? 'term' : null;
}

// ---- ファイルタブの保存形式 ------------------------------------------------
//
// ペインのファイルタブは、開いているファイル・未保存の編集・カーソル位置を
// editorState の leaf スライス (キー = ペインの id) に保存する。FilesTab と同じ形式を
// 使うので、検証 (sanitizeEditorState) も刈り込み (pruneEditorState) も共有できる。
//
// 違いは 1 つ: タブの並びと分割はペインのグループツリー (sessionGroupsState) が持つので、
// こちらのグループ木に意味のある構造は無い。**タブ 1 枚を 1 グループ**として並べる —
// カーソル位置 (viewState) が「グループ id → パス」で引かれるため、タブごとに決まった
// グループ id が要る。

/** ペインのファイルタブ 1 枚に振る、エディター状態 (viewState) 用のグループ id。 */
export function paneFileGroupId(key: string): string {
  return `pf:${key}`;
}

/** ペインのファイルタブ → editorState に保存するグループ木。 */
export function paneFilesToGroups(refs: OpenTabRef[]): GroupNode {
  const groups = refs.map((ref) => {
    const key = refKey(ref);
    return { type: 'leaf' as const, id: paneFileGroupId(key), tabs: [ref], activeKey: key };
  });
  if (groups.length === 0) return { type: 'leaf', id: 'pf-empty', tabs: [], activeKey: null };
  if (groups.length === 1) return groups[0];
  return { type: 'split', id: 'pf-root', dir: 'row', sizes: equalSizes(groups.length), children: groups };
}
