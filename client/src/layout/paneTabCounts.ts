import { create } from 'zustand';

/**
 * ペイン id → そこに置いてあるタブの枚数。ペインの中身 (SidePane) が書き、タイルの
 * ヘッダーの開閉ボタン (TilePane) が読む — 閉じているペインにも中身が生きているので、
 * 何枚あるかをボタンに出すため。
 *
 * レイアウト (leaf.panes) から数えないのは、ファイルタブの持ち主がレイアウトではなく
 * ペインのファイル状態 (usePaneFiles) だから。両者は React の木では兄弟 (タイルの chrome と
 * 安定ホストの中身) なので、tileBarSlots と同じくストア経由で受け渡す。
 * キーはペインの id (全ワークスペースを通して一意) なので、別々の worktree のタイルが並んでも混ざらない。
 */
interface PaneTabCountsState {
  counts: Record<string, number>;
  setCount: (paneId: string, count: number) => void;
  clearCount: (paneId: string) => void;
}

export const usePaneTabCounts = create<PaneTabCountsState>((set) => ({
  counts: {},
  setCount: (paneId, count) =>
    set((s) => (s.counts[paneId] === count ? s : { counts: { ...s.counts, [paneId]: count } })),
  clearCount: (paneId) =>
    set((s) => {
      if (!(paneId in s.counts)) return s;
      const { [paneId]: _drop, ...rest } = s.counts;
      return { counts: rest };
    }),
}));
