import { create } from 'zustand';
import type { WorktreeRef } from './workspaceTree';

/**
 * worktree 画面のドラッグ状態 (左の一覧の行、または並んでいる画面のヘッダーが持ち手)。
 * 落とし先は並んでいる各画面の 5 ゾーン (上下左右 = 隣へ分割して入れる / 中央 = 入れ替える)。
 *
 * タイル DnD (tileDnd.ts) と同じ理由でストアに持つ: dragover 中は dataTransfer の中身を
 * 読めないので判定はここを正とし、全画面がオーバーレイの出し入れで再描画される。
 * タイルやタブのドラッグとは別のストアなので、互いの落とし先は反応しない。
 */
interface WorkspaceDndState {
  dragging: WorktreeRef | null;
  start: (ref: WorktreeRef) => void;
  end: () => void;
}

export const useWorkspaceDnd = create<WorkspaceDndState>((set) => ({
  dragging: null,
  start: (ref) => set({ dragging: ref }),
  end: () => set((s) => (s.dragging === null ? s : { dragging: null })),
}));

/**
 * dataTransfer に載せる型。値は使わない (上の理由) が、Firefox はデータが 0 個だと
 * ドラッグを開始しない。text/plain にしない: エディターやターミナルへ落としたときに
 * 文字として入力されてしまう。
 */
export const WORKSPACE_DRAG_MIME = 'application/x-prontella-worktree';

// ドラッグが終わらなかったときの保険 (tabDnd.ts と同じ)。ドラッグ元の要素がドラッグ中に
// DOM から消えると dragend がどこにも届かず、オーバーレイが画面を覆ったまま残る。
// ドラッグ中はマウスイベントが来ないので、ボタンを押していない mousemove が届いたら
// ドラッグは終わっている。
if (typeof window !== 'undefined') {
  window.addEventListener(
    'mousemove',
    (e) => {
      if (e.buttons === 0 && useWorkspaceDnd.getState().dragging !== null) useWorkspaceDnd.getState().end();
    },
    true,
  );
}
