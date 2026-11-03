import { create } from 'zustand';

// 分報ビュー (全 worktree の分報カードを main 全体に並べる) のモード管理。
// monitorViewStore と同じ流儀: visited は持たず、永続化は sessionStorage (ウィンドウ単位)。

const ACTIVE_KEY = 'prontella.timesActive';

function detectActive(): boolean {
  try {
    return sessionStorage.getItem(ACTIVE_KEY) === '1';
  } catch {
    return false;
  }
}

interface TimesViewState {
  active: boolean;
  setActive: (active: boolean) => void;
}

export const useTimesView = create<TimesViewState>((set) => ({
  active: detectActive(),
  setActive: (active) => {
    try {
      sessionStorage.setItem(ACTIVE_KEY, active ? '1' : '0');
    } catch {
      // private mode etc.
    }
    set({ active });
  },
}));
