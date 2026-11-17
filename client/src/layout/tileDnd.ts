import { create } from 'zustand';

/**
 * タイル DnD (レイアウト再構成) のドラッグ状態。Sidebar のリポジトリー DnD と
 * 同じく「ドラッグ中の id はグローバルに 1 つ」だが、全 TilePane がオーバーレイの
 * 表示切替で再描画される必要があるため、モジュール変数ではなく zustand で持つ。
 * dataTransfer.getData は dragover 中に読めない (protected mode) ため、判定は
 * 常にこのストアを正とする。
 *
 * `root` (worktree のパス) も一緒に持つ: worktree 画面は並べて開けるので、別の画面の
 * タイルは落とし先にしない (タイルは自分の worktree の木の中でしか動かせない)。
 */
interface TileDndState {
  draggingId: string | null;
  /** ドラッグ中のタイルが属する worktree。 */
  root: string | null;
  start: (leafId: string, root: string) => void;
  end: () => void;
}

export const useTileDnd = create<TileDndState>((set) => ({
  draggingId: null,
  root: null,
  start: (leafId, root) => set({ draggingId: leafId, root }),
  end: () => set({ draggingId: null, root: null }),
}));
