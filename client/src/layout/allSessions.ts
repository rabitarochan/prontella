// 全 worktree のセッション (ターミナル / エージェント) の一覧と、作成・終了。
//
// ワークスペースには別々の worktree のタイルが並ぶので、一覧は worktree ごとではなく
// 全体で 1 つ持つ (useAllSessions を呼ぶのは WorkspaceArea だけ)。どのタイルが
// どのセッションを持つかは workspacesStore が決める。
//
// **顔ぶれも中身もプッシュ (/ws/events) が正**: サーバーは snapshot / session / removed で
// 全セッションの作成・更新・終了を流す (useAgentEvents)。API からの取得は (a) 初回表示を
// 速くするための 1 回と (b) プッシュが途絶えたときの 30 秒ごとの保険だけ。
// (一時ターミナルは、これまでどおり useTerminalSessions で自分のぶんだけを見る。)

import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { useAgentEvents } from '../agentEvents';
import { api } from '../api';
import { useDeck } from '../store';
import type { TerminalSession } from '../types';
import { recordSessionKinds } from './sessionKinds';

// /ws/events が死んでいる (半死ソケット等) ときの保険。通常はプッシュだけで顔ぶれが揃う。
const FALLBACK_POLL_MS = 30_000;

const useFetched = create<{ list: TerminalSession[] | null }>(() => ({ list: null }));

export async function reloadAllSessions(): Promise<void> {
  try {
    const list = await api.terminals();
    // kind レジストリを先に更新してから公開する (終了後のタブ分類用)
    recordSessionKinds(list);
    useFetched.setState({ list });
  } catch {
    // server restart etc. — next poll will recover
  }
}

/** プッシュの snapshot か初回フェッチのどちらかが届くまで null。 */
export function useAllSessions(): TerminalSession[] | null {
  const fetched = useFetched((s) => s.list);
  const live = useAgentEvents((s) => s.sessions);
  const liveLoaded = useAgentEvents((s) => s.loaded);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer !== null) return;
      timer = setInterval(() => void reloadAllSessions(), FALLBACK_POLL_MS);
    };
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    // ブラウザータブが非表示の間は保険のポーリングも止める。再表示の瞬間に 1 回同期する。
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stop();
      } else {
        void reloadAllSessions();
        start();
      }
    };
    void reloadAllSessions();
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stop();
    };
  }, []);

  // プッシュが揃っていればそれが顔ぶれ・中身の両方。揃う前は初回フェッチの結果に
  // プッシュ済みの中身を被せる。
  const merged = useMemo(() => {
    if (liveLoaded) return Object.values(live);
    return fetched === null ? null : fetched.map((session) => live[session.id] ?? session);
  }, [fetched, live, liveLoaded]);

  // 終了後のタブ分類 (sessionKinds) はプッシュ由来のセッションにも効かせる
  useEffect(() => {
    if (merged) recordSessionKinds(merged);
  }, [merged]);

  return merged;
}

/**
 * worktree `cwd` にターミナルを作る。
 *
 * `place` で呼び出し側がセッションの置き場を名乗る (タイルやペインへ入れる)。
 * ⚠ 養子縁組 (workspacesStore の reconcileSessions) より先に走るとは**限らない**:
 * サーバーは作成の応答より先に /ws/events へ流し、一覧に載るのはそのプッシュ。
 * だから名乗る側は「既にどこかへ入っていても成り立つ」形 (持ち主を**移す**) で名乗る。
 */
export async function createTerminalIn(
  cwd: string,
  run?: string,
  place?: (session: TerminalSession) => void,
): Promise<TerminalSession> {
  const session = await api.createTerminal(cwd, run);
  // 種類を先に記録する。place でタイルに入った id が、一覧に載るまでの間「種類不明」になり、
  // どのパネルにも出ない瞬間を作らないため
  recordSessionKinds([session]);
  place?.(session);
  await reloadAllSessions();
  await useDeck.getState().refresh();
  return session;
}

/** worktree `cwd` にエージェント (SDK チャット) を作る。`place` の決まりは createTerminalIn と同じ。 */
export async function createAgentIn(
  cwd: string,
  place?: (session: TerminalSession) => void,
  resume?: string,
): Promise<TerminalSession> {
  const session = await api.createAgent(cwd, resume);
  recordSessionKinds([session]);
  place?.(session);
  await reloadAllSessions();
  await useDeck.getState().refresh();
  return session;
}

/** 以前の会話を、どの形で開き直すか: 'cli' = ターミナルの Claude Code / 'agent' = エージェント (チャット)。 */
export type ResumeAs = 'cli' | 'agent';

/**
 * worktree `cwd` で、以前の会話 `sessionId` の続きを開く。`place` の決まりは createTerminalIn と同じ。
 * 同じ会話を別のタブが開いていると、サーバーが断る (例外になる)。
 */
export async function resumeConversationIn(
  cwd: string,
  as: ResumeAs,
  sessionId: string,
  place?: (session: TerminalSession) => void,
): Promise<TerminalSession> {
  const session = as === 'cli' ? await api.resumeInTerminal(cwd, sessionId) : await api.resumeInAgent(cwd, sessionId);
  recordSessionKinds([session]);
  place?.(session);
  await reloadAllSessions();
  await useDeck.getState().refresh();
  return session;
}

export async function killSession(id: string): Promise<void> {
  await api.killTerminal(id);
  await reloadAllSessions();
  await useDeck.getState().refresh();
}
