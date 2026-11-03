import { create } from 'zustand';
import { api } from '../api';
import { normPath } from '../sessionLocate';
import type { Report } from '../types';

// 分報ストア。初回は GET /api/times/reports で取り、以後は /ws/events の
// 'report' プッシュ (agentEvents.ts が add を呼ぶ) で先頭に積む。

const MAX_REPORTS = 500;

interface TimesState {
  /** 新しい順 */
  reports: Report[];
  loaded: boolean;
  load: () => Promise<void>;
  add: (report: Report) => void;
}

export const useTimes = create<TimesState>((set) => ({
  reports: [],
  loaded: false,
  load: async () => {
    const reports = await api.timesReports();
    set({ reports, loaded: true });
  },
  add: (report) =>
    set((s) => {
      if (s.reports.some((r) => r.id === report.id)) return s;
      return { reports: [report, ...s.reports].slice(0, MAX_REPORTS) };
    }),
}));

export interface WorktreeTimes {
  cwd: string;
  latest: Report;
  /** 新しい順 (タイムライン) */
  history: Report[];
}

/**
 * worktree (cwd) ごとに 1 カラムに畳む。カラムの並びは最初の投稿が古い順で固定
 * (TweetDeck のように、投稿が来てもカラムが動き回らない)。
 */
export function groupByWorktree(reports: Report[]): WorktreeTimes[] {
  const groups = new Map<string, WorktreeTimes>();
  for (const report of reports) {
    const key = normPath(report.cwd);
    const group = groups.get(key);
    if (group) group.history.push(report);
    else groups.set(key, { cwd: report.cwd, latest: report, history: [report] });
  }
  const first = (g: WorktreeTimes) => g.history[g.history.length - 1].ts;
  return [...groups.values()].sort((a, b) => first(a) - first(b));
}
