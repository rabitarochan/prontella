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
  /** 新しい順 */
  history: Report[];
}

/**
 * worktree (cwd) ごとに畳む。判断待ち (最新の分報に decision がある) を先頭、
 * あとは最新の投稿が新しい順。
 */
export function groupByWorktree(reports: Report[]): WorktreeTimes[] {
  const groups = new Map<string, WorktreeTimes>();
  for (const report of reports) {
    const key = normPath(report.cwd);
    const group = groups.get(key);
    if (group) group.history.push(report);
    else groups.set(key, { cwd: report.cwd, latest: report, history: [report] });
  }
  return [...groups.values()].sort((a, b) => {
    const da = a.latest.decision ? 1 : 0;
    const db = b.latest.decision ? 1 : 0;
    return db - da || b.latest.ts - a.latest.ts;
  });
}
