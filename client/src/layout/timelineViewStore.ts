import { create } from 'zustand';
import { loadPref, savePref } from '../agentEvents';

// タイムラインビュー (全 worktree のタイムラインカードを main 全体に並べる) のモード管理。
// monitorViewStore と同じ流儀: visited は持たず、永続化は sessionStorage (ウィンドウ単位)。
// 片付けたレーンと絞り込みは localStorage (ウィンドウをまたいで残す)。
// shortcut: ブラウザーごとの保存で端末間は同期しない。複数端末で使い始めたらサーバーへ移す

const ACTIVE_KEY = 'prontella.timelineActive';
const DISMISSED_KEY = 'prontella.timeline.dismissed';
const ACTIVE_ONLY_KEY = 'prontella.timeline.activeOnly';

// 旧称 (times) のキーで保存された設定を引き継ぐ (片付けたレーンが改名で全部戻らないように)
try {
  for (const key of [DISMISSED_KEY, ACTIVE_ONLY_KEY]) {
    const legacy = key.replace('.timeline.', '.times.');
    const value = localStorage.getItem(legacy);
    if (value === null) continue;
    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    localStorage.removeItem(legacy);
  }
} catch {
  // private mode etc.
}

function detectActive(): boolean {
  try {
    return sessionStorage.getItem(ACTIVE_KEY) === '1';
  } catch {
    return false;
  }
}

function loadDismissed(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveDismissed(dismissed: Record<string, number>): Record<string, number> {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
  } catch {
    // private mode etc.
  }
  return dismissed;
}

interface TimelineViewState {
  active: boolean;
  setActive: (active: boolean) => void;
  /** 片付けたレーン: 正規化した cwd → 片付けた時刻。それより新しい投稿が来たら再び出す */
  dismissed: Record<string, number>;
  dismiss: (key: string) => void;
  restoreAll: () => void;
  /** 実行中・判断待ちのレーンだけ表示する */
  activeOnly: boolean;
  setActiveOnly: (activeOnly: boolean) => void;
}

export const useTimelineView = create<TimelineViewState>((set) => ({
  active: detectActive(),
  setActive: (active) => {
    try {
      sessionStorage.setItem(ACTIVE_KEY, active ? '1' : '0');
    } catch {
      // private mode etc.
    }
    set({ active });
  },
  dismissed: loadDismissed(),
  dismiss: (key) => set((s) => ({ dismissed: saveDismissed({ ...s.dismissed, [key]: Date.now() }) })),
  restoreAll: () => set({ dismissed: saveDismissed({}) }),
  activeOnly: loadPref(ACTIVE_ONLY_KEY, false),
  setActiveOnly: (activeOnly) => {
    savePref(ACTIVE_ONLY_KEY, activeOnly);
    set({ activeOnly });
  },
}));
