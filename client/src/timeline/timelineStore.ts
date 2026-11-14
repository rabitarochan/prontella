import { create } from 'zustand';
import { api } from '../api';
import { normPath } from '../sessionLocate';
import type { Report } from '../types';

// タイムラインストア。初回は GET /api/timeline/reports で取り、以後は /ws/events の
// 'report' プッシュ (agentEvents.ts が add を呼ぶ) で先頭に積む。

const MAX_REPORTS = 500;

interface TimelineState {
  /** 新しい順 */
  reports: Report[];
  loaded: boolean;
  load: () => Promise<void>;
  add: (report: Report) => void;
}

export const useTimeline = create<TimelineState>((set) => ({
  reports: [],
  loaded: false,
  load: async () => {
    const reports = await api.timelineReports();
    set({ reports, loaded: true });
  },
  // 同じ id が来たら差し替え (途中経過 → 完了報告への格上げの再配信)。新規なら先頭に積む
  add: (report) =>
    set((s) => {
      if (s.reports.some((r) => r.id === report.id)) return { reports: s.reports.map((r) => (r.id === report.id ? report : r)) };
      return { reports: [report, ...s.reports].slice(0, MAX_REPORTS) };
    }),
}));

export interface WorktreeTimeline {
  cwd: string;
  /** null = 投稿はまだ無い (生きたセッションだけでできたカラム) */
  latest: Report | null;
  /** 新しい順 (タイムライン) */
  history: Report[];
  /** カラムの並び順の鍵: 最初の投稿、無ければセッション開始 */
  since: number;
}

export interface Thread {
  /** null = 指示の記録が無い投稿のまとまり (ターミナルで直接打った旧データなど) */
  instruction: Report | null;
  /** その指示への投稿。新しい順 */
  posts: Report[];
}

/**
 * 新しい順の history を、指示ごとのまとまりに切る (指示が新しい順)。
 * 投稿は**同じセッションの**直近の指示に付ける — 同じ worktree で複数のセッションが並走しても、
 * 片方の報告がもう片方の指示の下に混ざらない。
 */
export function splitThreads(history: Report[]): Thread[] {
  const threads: Thread[] = [];
  const latest = new Map<string, Thread>();
  for (let i = history.length - 1; i >= 0; i--) {
    const report = history[i];
    let thread = report.state === 'instruction' ? undefined : latest.get(report.term);
    if (!thread) {
      thread = { instruction: report.state === 'instruction' ? report : null, posts: [] };
      threads.push(thread);
      latest.set(report.term, thread);
    }
    if (report.state !== 'instruction') thread.posts.unshift(report);
  }
  return threads.reverse();
}

/**
 * worktree (cwd) ごとに 1 カラムに畳む。投稿の無い worktree でも生きたセッション
 * (`live`: cwd と開始時刻) があればカラムを立てる (判断待ちを見せるため)。
 * カラムの並びは最初の投稿 / セッション開始が古い順で固定
 * (TweetDeck のように、投稿が来てもカラムが動き回らない)。
 */
export function groupByWorktree(reports: Report[], live: { cwd: string; since: number }[] = []): WorktreeTimeline[] {
  const groups = new Map<string, WorktreeTimeline>();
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
