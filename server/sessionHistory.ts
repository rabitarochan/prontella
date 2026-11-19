import { getSessionInfo, getSessionMessages, listSessions, type SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { MAX_EVENTS, type AgentChatEvent } from './agentSession.js';
import { isClaudeSessionId } from './claudeSessionId.js';
import { rowEvents } from './ptyChat.js';
import type { TranscriptRow } from './timeline/capture.js';

/**
 * worktree の「以前のセッション」— Claude Code 自身が ~/.claude/projects に残している会話の記録。
 *
 * CLI (ターミナルの claude) も Agent (Agent SDK) も VS Code 拡張も同じ場所へ書くので、どこで始めた
 * 会話でも一覧に出て、どちらの形でも再開できる。実測 (2026-11-19、Claude Code 2.1.328 / SDK 0.3.322):
 * CLI で始めた会話を Agent で再開し、さらに CLI へ戻しても、同じ ID のまま続きとして読めた。
 *
 * 一覧も中身も SDK の関数で読む (記録ファイルの置き場と形を自前で解釈しない)。
 */

export interface HistoryEntry {
  /** Claude Code の会話 ID。再開の鍵。 */
  sessionId: string;
  /** 付けた名前 / 自動の要約 / 最初の指示のどれか (1 行)。無ければ空文字。 */
  title: string;
  updatedAt: number;
  branch: string | null;
}

/** 一覧に出す件数。VS Code 拡張や素のターミナルの会話も混ざるので、新しい順に絞る。 */
export const HISTORY_LIMIT = 20;
const TITLE_MAX = 80;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= TITLE_MAX ? line : line.slice(0, TITLE_MAX - 1) + '…';
}

function toEntry(s: SDKSessionInfo): HistoryEntry {
  return {
    sessionId: s.sessionId,
    title: oneLine(s.customTitle || s.summary || s.firstPrompt || ''),
    updatedAt: s.lastModified,
    branch: s.gitBranch || null,
  };
}

/** worktree `dir` で始めた会話を新しい順に。 */
export async function listHistory(dir: string, limit = HISTORY_LIMIT): Promise<HistoryEntry[]> {
  // includeWorktrees: false — タイル 1 枚 = worktree 1 つ。同じリポジトリーの別の worktree の会話は
  // 混ぜない (再開は始めたディレクトリーでしかできない)。
  const sessions = await listSessions({ dir, limit, includeWorktrees: false });
  return sessions.filter((s) => isClaudeSessionId(s.sessionId)).map(toEntry);
}

/** worktree `dir` で始めた会話 `sessionId`。その worktree の記録に無ければ null。 */
export async function findHistoryEntry(dir: string, sessionId: string): Promise<HistoryEntry | null> {
  const info = await getSessionInfo(sessionId, { dir });
  return info ? toEntry(info) : null;
}

export type ResumeCheck = { ok: true; sessionId: string } | { ok: false; status: 400 | 409; error: string };

/**
 * 「この会話の続きを開く」要求の検証。
 *
 * 409 = その会話を別のタブが開いている。**同じ会話を 2 か所から同時に書かせない** — どちらも同じ
 * 記録ファイルへ追記するので、続きが枝分かれする。開いているタブを閉じて (Claude を終了して)
 * から再開する。
 */
export function checkResumeRequest(value: unknown, ownerOf: (sessionId: string) => { title: string } | null): ResumeCheck {
  if (!isClaudeSessionId(value)) return { ok: false, status: 400, error: '不正な会話 ID です' };
  const owner = ownerOf(value);
  if (owner) return { ok: false, status: 409, error: `この会話は別のタブで開いています: ${owner.title}` };
  return { ok: true, sessionId: value };
}

/**
 * 記録の中で、人の指示ではない user 行の本文が名乗るタグ。
 * 大半は下の印 (is_meta / origin) で先に落ちる。ここは 1 行の中にブロックとして混ざるもの
 * (`<ide_opened_file>` は人の指示と同じ行に付く) と、印の無い古い記録のための網。
 */
const MACHINE_TAGS = new Set([
  'task-notification',
  'agent-message',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'system-reminder',
  'ide_opened_file',
  'ide_selection',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
]);

function isMachineText(text: string): boolean {
  const head = text.trimStart();
  if (head.startsWith('[Request interrupted')) return true;
  const tag = /^<([A-Za-z][\w-]*)/.exec(head);
  return tag !== null && MACHINE_TAGS.has(tag[1].toLowerCase());
}

/**
 * 記録の 1 行が「人が打った指示」なら、その本文。違えば null。
 *
 * user 行には、ツールの結果・サブエージェントの報告・タスクの完了通知・圧縮の要約・ローカル
 * コマンドの出力も同じ type で入っている。実際の会話 25 本の user 行を分類して決めた (2026-11-19):
 *
 *   origin.kind   印                          本文の先頭              件数  扱い
 *   human         -                           普通の文                 36   指示
 *   (無し)        -                           普通の文                  6   指示 (origin を持たない記録)
 *   human         isQueuedCommand             普通の文                  2   指示 (実行中に送った指示)
 *   human         -                           <ide_opened_file> + 文    2   指示 (タグのブロックだけ落とす)
 *   (無し)        is_meta + isCompactSummary  要約                      5   落とす
 *   (無し)        -                           [Request interrupted      4   落とす
 *   (無し)        isCompletedLocalCommand     <command-name> など       3   落とす
 *   peer          is_meta                     報告                      7   落とす
 *   task-notification  isQueuedCommand        <task-notification>      11   落とす
 */
export function humanPrompt(row: unknown): { text: string; images: number } | null {
  if (typeof row !== 'object' || row === null) return null;
  const r = row as Record<string, unknown>;
  if (r.type !== 'user' || r.parent_tool_use_id) return null;
  if (r.is_meta === true || r.isMeta === true || r.isCompactSummary === true || r.isCompletedLocalCommand === true) return null;
  const origin = r.origin;
  if (typeof origin === 'object' && origin !== null && (origin as { kind?: unknown }).kind !== 'human') return null;

  const content = (r.message as { content?: unknown } | null | undefined)?.content;
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const texts: string[] = [];
  let images = 0;
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'image') images += 1;
    else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() && !isMachineText(b.text)) texts.push(b.text.trim());
  }
  if (texts.length === 0) return null;
  return { text: texts.join('\n'), images };
}

function timestampOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * 会話の記録 → チャット欄のイベント。再開したとき、それまでのやり取りを見せるために使う。
 * 新しい順ではなく記録の順 (古い → 新しい)。サブエージェントの中のやり取りは載せない
 * (親の会話欄ではツール呼び出し 1 個として見えている)。
 */
export function historyEvents(rows: readonly unknown[]): AgentChatEvent[] {
  const events: AgentChatEvent[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as Record<string, unknown>;
    if (r.parent_tool_use_id) continue;
    const ts = timestampOf(r.timestamp);
    const prompt = humanPrompt(r);
    if (prompt) events.push({ kind: 'user', text: prompt.text, ...(prompt.images > 0 ? { images: prompt.images } : {}), ts });
    // 本文・思考・ツール呼び出し・ツール結果は CLI パネルと同じ読み方 (ptyChat.ts)
    events.push(...rowEvents(r as TranscriptRow, ts));
  }
  return events.length <= MAX_EVENTS ? events : events.slice(events.length - MAX_EVENTS);
}

/** 会話 `sessionId` のこれまでのやり取り。記録が見つからなければ空。 */
export async function loadHistoryEvents(dir: string, sessionId: string): Promise<AgentChatEvent[]> {
  return historyEvents(await getSessionMessages(sessionId, { dir }));
}
