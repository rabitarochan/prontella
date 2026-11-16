import { create } from 'zustand';

/**
 * タブ DnD (グループ内の並べ替え / グループ間移動 / 端ドロップでの分割作成) の
 * ドラッグ状態。ファイル・ターミナル・エージェントの全タブパネルで 1 つを共有する。
 *
 * tileDnd.ts と同じ動機: dataTransfer.getData は dragover 中に読めない
 * (protected mode) ため、判定は常にこのストアを正とする。タイル DnD (tileDnd) とは
 * 独立 — どちらかがドラッグ中はもう一方の dragstart は発火しない (ドラッグは同時に 1 つ)。
 *
 * ストアは「何がドラッグされているか」だけを持ち、**受けるかどうかは受け側が決める**
 * (TabStrip / TabDropOverlay の `accepts`)。いまの規則 (どれも同じ worktree の中だけ):
 * - ファイルパネル: scope が 'file' なら別タイル / ペインからでも受ける
 *   (transferRegistry で中身ごと運ぶ)
 * - セッションパネル: 自分のタブ (scope と sourceLeafId が一致) はグループ間の移動、
 *   ほかのタイル / ペインのタブは**所有の移転** (tileTree.moveSessionTo) として受ける。
 *   受ける種類はビューごと: ターミナルは PTY ('term' / 'cli')、エージェントは 'chat'、
 *   CLI ビューは 'cli'
 * - 右ペイン / 下ペイン: 全種類を受ける (種類の混ざったタブ列)
 */
export type TabScope = 'file' | 'term' | 'chat' | 'cli';

export interface TabDrag {
  /** タブの種類 (ペインのタブ列は種類が混ざるので、パネルではなくタブごとに決まる)。 */
  scope: TabScope;
  /**
   * ドラッグ元の worktree パス。受け側は自分の worktree と一致するものだけ受ける —
   * ファイルタブのパスもセッションの所有も worktree の中でしか意味を持たない
   * (複数の worktree を同時に開いたとき、別の worktree へ落とせてはいけない)。
   */
  root: string;
  /** ドラッグ元の持ち主 (タイルの leaf id / ペインの id)。 */
  sourceLeafId: string;
  sourceGroupId: string;
  /** タブのキー (ファイル = tabKey(kind, path)、セッション = セッション id)。 */
  key: string;
}

interface TabDndState {
  drag: TabDrag | null;
  start: (drag: TabDrag) => void;
  end: () => void;
}

export const useTabDnd = create<TabDndState>((set) => ({
  drag: null,
  start: (drag) => set({ drag }),
  end: () => set({ drag: null }),
}));

// ドラッグの終わりを取りこぼしたときの保険。
//
// 終わりは TabStrip の dragend / 各ドロップ先の drop で片付けるが、**ドラッグ中に元の
// タブが消える**と (ドラッグしていたセッションが終了した等) dragend を受ける要素が
// 無くなり、`drag` が残る。残っている間、そのタブを受けられる全パネルの本文に
// ドロップ受けが被さったままになり、クリックが届かなくなる。受けるパネルが worktree
// 全体に広がったので、放置できる範囲ではなくなった。
//
// ドラッグ中はマウスイベントが来ない (ドラッグイベントに置き換わる)。ボタンを押して
// いない mousemove が来たなら、ドラッグはもう終わっている。
if (typeof window !== 'undefined') {
  window.addEventListener(
    'mousemove',
    (e) => {
      if (e.buttons === 0 && useTabDnd.getState().drag !== null) useTabDnd.getState().end();
    },
    true,
  );
}
