// 左の一覧 (デッキのカード・コマンドパレットも同じ) で worktree を押したときの動き。
//
//   arrange: 表示中のワークスペースに、その worktree のタイルを並べる (既定)
//   switch:  その worktree の画面 (ワークスペース) へ切り替える。無ければ専用のものを作る
//
// どちらでも、一覧からドラッグして落とせば並べられる。
// themeStore / langStore と同じ流儀: zustand + localStorage、React の外からも getState() で読める。

import { create } from 'zustand';

export type WorktreeClick = 'arrange' | 'switch';

const STORAGE_KEY = 'prontella.worktreeClick';

function load(): WorktreeClick {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'switch' ? 'switch' : 'arrange';
  } catch {
    return 'arrange'; // private mode etc.
  }
}

interface WorktreeClickState {
  mode: WorktreeClick;
  setMode: (mode: WorktreeClick) => void;
}

export const useWorktreeClick = create<WorktreeClickState>((set) => ({
  mode: load(),
  setMode: (mode) => {
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // private mode etc.
    }
    set({ mode });
  },
}));
