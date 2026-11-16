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
 * (TabStrip / TabDropOverlay の `accepts`)。いまの規則:
 * - ファイルパネル: scope が 'file' なら別タイルからでも受ける (transferRegistry で中身ごと運ぶ)
 * - セッションパネル: scope と sourceLeafId が自分と一致するものだけ受ける。セッションの
 *   所有者は tileTree の leaf.sessions なので、leaf をまたぐ移動は所有権の移転になる
 */
export type TabScope = 'file' | 'term' | 'chat' | 'cli';

export interface TabDrag {
  /** どの種類のタブパネルから出たドラッグか。 */
  scope: TabScope;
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
