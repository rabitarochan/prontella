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
  // 同じ id が来たら差し替え (resolve 後の再配信)。新規なら先頭に積む
  add: (report) =>
    set((s) => {
      if (s.reports.some((r) => r.id === report.id)) return { reports: s.reports.map((r) => (r.id === report.id ? report : r)) };
      return { reports: [report, ...s.reports].slice(0, MAX_REPORTS) };
    }),
}));

export interface WorktreeTimes {
  cwd: string;
  /** null = 投稿はまだ無い (生きたセッションだけでできたカラム) */
  latest: Report | null;
  /** 新しい順 (タイムライン) */
  history: Report[];
  /** カラムの並び順の鍵: 最初の投稿、無ければセッション開始 */
  since: number;
}

/**
 * worktree (cwd) ごとに 1 カラムに畳む。投稿の無い worktree でも生きたセッション
 * (`live`: cwd と開始時刻) があればカラムを立てる (判断待ちを見せるため)。
 * カラムの並びは最初の投稿 / セッション開始が古い順で固定
 * (TweetDeck のように、投稿が来てもカラムが動き回らない)。
 */
export function groupByWorktree(reports: Report[], live: { cwd: string; since: number }[] = []): WorktreeTimes[] {
  const groups = new Map<string, WorktreeTimes>();
  for (const report of reports) {
    const key = normPath(report.cwd);
    const group = groups.get(key);
    if (group) group.history.push(report);
    else groups.set(key, { cwd: report.cwd, latest: report, history: [report], since: report.ts });
  }
  for (const g of groups.values()) g.since = g.history[g.history.length - 1].ts;
  for (const s of live) {
    const key = normPath(s.cwd);
    const group = groups.get(key);
    if (!group) groups.set(key, { cwd: s.cwd, latest: null, history: [], since: s.since });
    else if (group.history.length === 0) group.since = Math.min(group.since, s.since);
  }
  return [...groups.values()].sort((a, b) => a.since - b.since);
}
