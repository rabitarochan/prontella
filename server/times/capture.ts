import fs from 'node:fs';
import type { Report, ReportOrigin, ReportState, TimesStore } from './store.js';

/**
 * 分報の機械収集。エージェントに投稿させず、ツールの合間に書いた本文をそのまま拾う。
 *
 * Why (2026-11-10 実測): post_report の自発投稿は 120 ツールのターンでも途中経過 1.4 件、
 * 3 割強のターンで 0 件だった。一方、本文のテキスト片は同じターンに 7 件あり、
 * 「調べた → こうだったのでこうする → 終えた」の粒度そのものだった。
 *
 *  - SDK チャット: agentSession.ts が assistant メッセージの text ブロックごとに post() を呼ぶ
 *  - PTY: hook ペイロードの transcript_path を tail する (PtyCapture)
 */

export interface TimesDeps {
  store: TimesStore;
  onReport: (report: Report) => void;
}

const TEXT_MAX = 8_000;

export function post(deps: TimesDeps, term: string, origin: ReportOrigin, state: ReportState, text: string): Report {
  const report = deps.store.insert({ term, ...origin, state, done: text.slice(0, TEXT_MAX) });
  deps.onReport(report);
  return report;
}

/** ターンが終わったら、最後の途中経過を完了報告に格上げして再配信する。 */
export function markDone(deps: TimesDeps, id: number): void {
  const report = deps.store.markDone(id);
  if (report) deps.onReport(report);
}

/**
 * トランスクリプト (JSONL) の offset 以降から、リードの本文テキスト片を取り出す。
 * 書きかけの最終行は読まず、次回に回す。since より前の行 (resume で複製された履歴) は捨てる。
 */
export function readNewTexts(file: string, offset: number, since: number): { texts: string[]; offset: number } {
  const { rows, offset: next } = readNewRows(file, offset, since);
  const texts: string[] = [];
  for (const entry of rows) {
    if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content as { type?: unknown; text?: unknown }[]) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text.trim());
    }
  }
  return { texts, offset: next };
}

export interface TranscriptRow {
  type?: unknown;
  isSidechain?: unknown;
  timestamp?: unknown;
  message?: { content?: unknown; model?: unknown; usage?: unknown };
}

/** トランスクリプトの offset 以降の行 (リードのもの、since 以降)。CLI パネル (ptyChat.ts) も使う。 */
export function readNewRows(file: string, offset: number, since: number): { rows: TranscriptRow[]; offset: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { rows: [], offset }; // 最初の UserPromptSubmit の時点ではまだ無い (実測)
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = size < offset ? 0 : offset; // 切り詰められたら頭から (since が古い行を弾く)
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a) + 1;
    const rows: TranscriptRow[] = [];
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line) continue;
      let entry: TranscriptRow;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object' || entry.isSidechain) continue;
      if (typeof entry.timestamp === 'string' && Date.parse(entry.timestamp) < since) continue;
      rows.push(entry);
    }
    return { rows, offset: start + end };
  } finally {
    fs.closeSync(fd);
  }
}

/** 実測: 本文は hook 発火の約 300ms 以内にトランスクリプトへ書かれる (発火時点ではまだ無い)。 */
const DRAIN_DELAY_MS = 1000;

interface Tail {
  file: string;
  offset: number;
  since: number;
  timer: NodeJS.Timeout | null;
  /** このターンで最後に入れた途中経過。idle になったら done に格上げする */
  last: number | null;
}

/** PTY セッションの分報収集。hook を受けるたびに onHook を呼ぶ。 */
export class PtyCapture {
  private tails = new Map<string, Tail>();

  constructor(
    private readonly deps: TimesDeps,
    /** PTY セッション id → 投稿元と「ターンが終わったか」。消えたセッションは null */
    private readonly session: (term: string) => (ReportOrigin & { idle: boolean }) | null,
    private readonly delayMs = DRAIN_DELAY_MS,
  ) {}

  onHook(term: string, payload: Record<string, unknown>): void {
    // 子 (サブエージェント) のイベントは transcript_path が親と同じで、本文も親のものではない
    if (typeof payload.agent_id === 'string' && payload.agent_id) return;
    const file = payload.transcript_path;
    if (typeof file !== 'string' || !file) return;
    let tail = this.tails.get(term);
    if (!tail || tail.file !== file) {
      if (tail?.timer) clearTimeout(tail.timer);
      let offset = 0;
      try {
        offset = fs.statSync(file).size; // resume した既存の履歴は流さない
      } catch {
        // 新規セッションはまだファイルが無い
      }
      tail = { file, offset, since: Date.now(), timer: null, last: null };
      this.tails.set(term, tail);
    }
    const event = payload.hook_event_name;
    if (event === 'UserPromptSubmit') {
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      // バックグラウンドの子の完了通知もリードの UserPromptSubmit で届く (実測)。人の指示ではない
      if (prompt && !prompt.startsWith('<task-notification')) {
        this.drain(term); // 前のターンの残りを指示より先に並べる
        const origin = this.session(term);
        if (origin) post(this.deps, term, origin, 'instruction', prompt);
        tail.last = null;
      }
    }
    // Stop の最終本文は発火後に書かれるので、Stop では必ず待ち直す
    if (event === 'Stop' && tail.timer) {
      clearTimeout(tail.timer);
      tail.timer = null;
    }
    if (!tail.timer) {
      const current = tail;
      current.timer = setTimeout(() => {
        current.timer = null;
        this.drain(term);
      }, this.delayMs);
      current.timer.unref();
    }
  }

  private drain(term: string): void {
    const tail = this.tails.get(term);
    if (!tail) return;
    const origin = this.session(term);
    if (!origin) {
      if (tail.timer) clearTimeout(tail.timer);
      this.tails.delete(term);
      return;
    }
    const { texts, offset } = readNewTexts(tail.file, tail.offset, tail.since);
    tail.offset = offset;
    for (const text of texts) tail.last = post(this.deps, term, origin, 'working', text).id;
    if (origin.idle && tail.last !== null) {
      markDone(this.deps, tail.last);
      tail.last = null;
    }
  }
}
