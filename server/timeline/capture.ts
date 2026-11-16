import fs from 'node:fs';
import type { Report, ReportOrigin, ReportState, TimelineStore } from './store.js';

/**
 * タイムラインの機械収集。エージェントに投稿させず、思考の要約と本文を拾う。
 * 出すのは 3 種類: 人の指示 / 各思考ブロックの最初の 1 文 (思考が無ければ本文) / ターン最後の報告。
 *
 * Why (2026-11-10 実測): post_report の自発投稿は 120 ツールのターンでも途中経過 1.4 件、
 * 3 割強のターンで 0 件だった。一方、本文のテキスト片は同じターンに 7 件あり、
 * 「調べた → こうだったのでこうする → 終えた」の粒度そのものだった。
 *
 *  - SDK チャット: agentSession.ts が assistant メッセージの text ブロックごとに post() を呼ぶ
 *  - PTY: hook ペイロードの transcript_path を tail する (PtyCapture)
 */

export interface TimelineDeps {
  store: TimelineStore;
  onReport: (report: Report) => void;
}

const TEXT_MAX = 8_000;

export function post(deps: TimelineDeps, term: string, origin: ReportOrigin, state: ReportState, text: string): Report {
  const report = deps.store.insert({ term, ...origin, state, done: text.slice(0, TEXT_MAX) });
  deps.onReport(report);
  return report;
}

/** ターンが終わったら、最後の途中経過を完了報告に格上げして再配信する。 */
export function markDone(deps: TimelineDeps, id: number): void {
  const report = deps.store.markDone(id);
  if (report) deps.onReport(report);
}

export interface Block {
  type: 'thinking' | 'text';
  text: string;
}

/** 思考の要約の最初の 1 文 (最初の段落の文末まで。文末が無ければ段落ごと)。 */
export function firstSentence(thinking: string): string {
  const para = thinking.trim().split('\n', 1)[0] ?? '';
  // 半角の文末は後ろが空白か行末のときだけ切る (calc.js の . で切らない)。全角はそのまま切る
  const m = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(para);
  return (m ? m[0] : para).slice(0, 300);
}

/**
 * ターン 1 回ぶんのタイムラインの出し手。SDK チャットと PtyCapture が同じ選別を通す。
 *
 * Why (2026-11-11 実測): 思考ブロックは「考えている単位」ごとに 1 つ出て、冒頭が観測か結論になっている。
 * 思考の後に続く本文は同じ内容の実況なので出さず、ターン最後の 1 つだけ報告として出す。
 * 思考が無い (要約が空 / 思考しなかった) ときは従来どおり本文を途中経過として出す。
 */
export class TurnReporter {
  /** 直前の本文より後に思考を出したか */
  private thought = false;
  /** 思考の後に来た本文。ターンがここで終われば報告、続きがあれば捨てる */
  private held: string | null = null;
  /** 途中経過として出した最後の本文。ターンが終わったら done に格上げする */
  private last: number | null = null;

  constructor(private readonly deps: TimelineDeps) {}

  block(term: string, origin: ReportOrigin, block: Block): void {
    if (block.type === 'thinking') {
      const line = firstSentence(block.text);
      if (!line) return;
      this.thought = true;
      this.held = null;
      post(this.deps, term, origin, 'working', line);
      return;
    }
    const text = block.text.trim();
    if (!text) return;
    this.held = null;
    if (this.thought) {
      this.held = text;
      this.thought = false;
    } else {
      this.last = post(this.deps, term, origin, 'working', text).id;
    }
  }

  end(term: string, origin: ReportOrigin): void {
    if (this.held !== null) post(this.deps, term, origin, 'done', this.held);
    else if (this.last !== null) markDone(this.deps, this.last);
    this.reset();
  }

  /** 新しい指示が来た (前のターンの持ち越しを捨てる) */
  reset(): void {
    this.thought = false;
    this.held = null;
    this.last = null;
  }
}

/**
 * トランスクリプト (JSONL) の offset 以降から、リードの思考 (中身があるもの) と本文を順に取り出す。
 * 書きかけの最終行は読まず、次回に回す。since より前の行 (resume で複製された履歴) は捨てる。
 */
export function readNewBlocks(file: string, offset: number, since: number): { blocks: Block[]; offset: number } {
  const { rows, offset: next } = readNewRows(file, offset, since);
  const blocks: Block[] = [];
  for (const entry of rows) {
    if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content as { type?: unknown; text?: unknown; thinking?: unknown }[]) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) blocks.push({ type: 'text', text: block.text });
      else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) blocks.push({ type: 'thinking', text: block.thinking });
    }
  }
  return { blocks, offset: next };
}

export interface TranscriptRow {
  type?: unknown;
  /** type が 'system' の行の種別 ('compact_boundary' 等) */
  subtype?: unknown;
  /** subtype が 'compact_boundary' の行に付く (trigger / preTokens / postTokens / durationMs) */
  compactMetadata?: unknown;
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
  reporter: TurnReporter;
}

/** PTY セッションのタイムライン収集。hook を受けるたびに onHook を呼ぶ。 */
export class PtyCapture {
  private tails = new Map<string, Tail>();

  constructor(
    private readonly deps: TimelineDeps,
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
      tail = { file, offset, since: Date.now(), timer: null, reporter: new TurnReporter(this.deps) };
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
        tail.reporter.reset();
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
    const { blocks, offset } = readNewBlocks(tail.file, tail.offset, tail.since);
    tail.offset = offset;
    for (const block of blocks) tail.reporter.block(term, origin, block);
    if (origin.idle) tail.reporter.end(term, origin);
  }
}
