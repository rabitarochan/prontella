import fs from 'node:fs';
import type { WebSocket } from 'ws';
import { MAX_EVENTS, capInput, capText, compactEvent, resultText, validAnswers, type AgentChatEvent } from './agentSession.js';
import type { PtyManager } from './pty.js';
import { onSessionEvent } from './sessionEvents.js';
import { readNewRows, type TranscriptRow } from './timeline/capture.js';

/**
 * CLI パネル: PTY で動く Claude Code (TUI) を、chat (SDK) と同じ /ws/agent のプロトコルで見せる。
 * クライアントは ChatView をそのまま使う。
 *
 *  - 表示: hook の transcript_path を tail し、本文・ツール呼び出し・ツール結果をイベントにする
 *  - 入力: 指示は PTY へ貼り付け、許可要求は保留中の PermissionRequest hook に応答する (ptyDecisions.ts)
 *
 * 実測 (claude 2.1.322): 思考ブロックはトランスクリプト上で空、文字単位のストリーミングは無い。
 * モデル切り替え・画像添付は中継しない (同じセッションをターミナルで開けば TUI で操作できる)。
 */

/** TUI の Shift+Tab 巡回順 (実測、ChatView の MODES と同じ並び)。 */
const MODE_CYCLE = ['default', 'acceptEdits', 'plan', 'auto'];
/** 本文は hook 発火の約 300ms 以内にトランスクリプトへ書かれる。Stop の最終本文は発火後に書かれるので長めに待つ (実測) */
const DRAIN_MS = 500;
const DRAIN_STOP_MS = 1000;

/** トランスクリプト 1 行 → チャットのイベント。人の指示は hook (UserPromptSubmit) 側で積むのでここでは拾わない。 */
export function rowEvents(row: TranscriptRow, ts: number): AgentChatEvent[] {
  // 会話の圧縮の境界 (実測 2026-11-16: type 'system' / subtype 'compact_boundary' / compactMetadata)
  if (row.type === 'system' && row.subtype === 'compact_boundary') {
    const event = compactEvent(row.compactMetadata, ts);
    return event ? [event] : [];
  }
  const content = row.message?.content;
  if (!Array.isArray(content)) return [];
  const events: AgentChatEvent[] = [];
  for (const block of content as Record<string, unknown>[]) {
    if (!block || typeof block !== 'object') continue;
    if (row.type === 'assistant') {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        events.push({ kind: 'assistant', text: block.text, ts });
      } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
        events.push({ kind: 'thinking', text: capText(block.thinking), ts });
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        events.push({ kind: 'tool_use', id: block.id, tool: block.name, input: capInput(block.input), ts });
      }
    } else if (row.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      events.push({ kind: 'tool_result', toolUseId: block.tool_use_id, text: capText(resultText(block.content)), isError: block.is_error === true, ts });
    }
  }
  return events;
}

/** いまのモードから目的のモードまでの Shift+Tab の回数。いまのモードが分からなければ null。 */
export function modeSteps(current: string | null, target: string): number | null {
  const from = MODE_CYCLE.indexOf(current ?? '');
  const to = MODE_CYCLE.indexOf(target);
  return from === -1 || to === -1 ? null : (to - from + MODE_CYCLE.length) % MODE_CYCLE.length;
}

interface Chat {
  events: AgentChatEvent[];
  sockets: Set<WebSocket>;
  file: string | null;
  offset: number;
  since: number;
  timer: NodeJS.Timeout | null;
  /** ターンが終わった (Stop = 'success' / 停止ボタン = 'interrupted')。次の drain で区切りを積む */
  turnEnd: string | null;
  meta: { model: string | null; permissionMode: string | null; effort: null; thinking: boolean };
  stats: { contextTokens: number | null; contextWindow: null };
}

export class PtyChat {
  private chats = new Map<string, Chat>();

  constructor(private readonly pty: PtyManager) {
    onSessionEvent((msg) => {
      const chat = this.chats.get(msg.session?.id ?? msg.id ?? '');
      if (!chat) return;
      if (msg.type === 'removed' && msg.id) {
        if (chat.timer) clearTimeout(chat.timer);
        this.broadcast(chat, { type: 'exit' });
        this.chats.delete(msg.id);
      } else if (msg.type === 'session' && msg.session) {
        this.broadcast(chat, { type: 'status', status: msg.session.status });
        this.broadcast(chat, { type: 'requests', requests: msg.session.requests ?? [] });
        this.broadcast(chat, { type: 'subagents', subagents: msg.session.activity?.subagents ?? [] });
      }
    });
  }

  private chat(term: string): Chat {
    let chat = this.chats.get(term);
    if (!chat) {
      chat = {
        events: [],
        sockets: new Set(),
        file: null,
        offset: 0,
        since: Date.now(),
        timer: null,
        turnEnd: null,
        meta: { model: null, permissionMode: null, effort: null, thinking: true },
        stats: { contextTokens: null, contextWindow: null },
      };
      this.chats.set(term, chat);
    }
    return chat;
  }

  /** PTY セッションの hook を受けるたびに呼ぶ (GUI が繋がる前の分も溜めておく)。 */
  onHook(term: string, payload: Record<string, unknown>): void {
    if (typeof payload.agent_id === 'string' && payload.agent_id) return; // 子のイベントは親の会話ではない
    const chat = this.chat(term);
    if (typeof payload.permission_mode === 'string' && payload.permission_mode !== chat.meta.permissionMode) {
      chat.meta = { ...chat.meta, permissionMode: payload.permission_mode };
      this.broadcast(chat, { type: 'meta', meta: chat.meta });
    }
    const file = payload.transcript_path;
    if (typeof file === 'string' && file && file !== chat.file) {
      chat.file = file;
      chat.since = Date.now();
      try {
        chat.offset = fs.statSync(file).size; // shortcut: resume した既存の履歴は出さない。要るなら頭から読む
      } catch {
        chat.offset = 0; // 新規セッションはまだファイルが無い
      }
    }
    const event = payload.hook_event_name;
    if (event === 'UserPromptSubmit') {
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      // バックグラウンドの子の完了通知もリードの UserPromptSubmit で届く (実測)。人の指示ではない
      if (prompt && !prompt.startsWith('<task-notification')) {
        this.drain(term); // 前の本文を指示より先に並べる
        this.push(chat, { kind: 'user', text: prompt, ts: Date.now() });
      }
    }
    if (event === 'Stop') chat.turnEnd = 'success';
    this.schedule(term, chat);
  }

  private schedule(term: string, chat: Chat): void {
    // ターン終了の本文は遅れて書かれるので、待ち直す
    if (chat.turnEnd && chat.timer) {
      clearTimeout(chat.timer);
      chat.timer = null;
    }
    if (chat.timer) return;
    chat.timer = setTimeout(() => {
      chat.timer = null;
      this.drain(term);
    }, chat.turnEnd ? DRAIN_STOP_MS : DRAIN_MS);
    chat.timer.unref();
  }

  private drain(term: string): void {
    const chat = this.chats.get(term);
    if (!chat) return;
    if (chat.file) {
      const { rows, offset } = readNewRows(chat.file, chat.offset, chat.since);
      chat.offset = offset;
      for (const row of rows) {
        for (const event of rowEvents(row, Date.now())) {
          this.push(chat, event);
          // 圧縮したら、次の応答を待たずにコンテキスト表示を圧縮後の値へ下げる
          if (event.kind === 'compact' && event.postTokens !== null && event.postTokens !== chat.stats.contextTokens) {
            chat.stats = { ...chat.stats, contextTokens: event.postTokens };
            this.broadcast(chat, { type: 'stats', stats: chat.stats });
          }
        }
        if (row.type !== 'assistant') continue;
        const { model, usage } = row.message ?? {};
        if (typeof model === 'string' && model !== chat.meta.model) {
          chat.meta = { ...chat.meta, model };
          this.broadcast(chat, { type: 'meta', meta: chat.meta });
        }
        // コンテキスト使用量 = この API 呼び出しのプロンプト全量 + 出力 (agentSession.ts と同じ式)
        const u = (usage ?? {}) as Record<string, unknown>;
        const tokens = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].reduce((sum, key) => sum + (typeof u[key] === 'number' ? (u[key] as number) : 0), 0);
        if (tokens > 0 && tokens !== chat.stats.contextTokens) {
          chat.stats = { ...chat.stats, contextTokens: tokens };
          this.broadcast(chat, { type: 'stats', stats: chat.stats });
        }
      }
    }
    if (chat.turnEnd) {
      this.push(chat, { kind: 'result', subtype: chat.turnEnd, costUsd: null, durationMs: null, ts: Date.now() });
      chat.turnEnd = null;
    }
    // hook の合間に書かれた本文も出す (長い本文やツール呼び出しの行は hook より遅れて書かれることがある)
    if (this.pty.info(term)?.status === 'busy') this.schedule(term, chat);
  }

  /** /ws/agent の接続。PTY セッションでなければ false。 */
  attach(id: string, ws: WebSocket): boolean {
    const info = this.pty.info(id);
    if (!info) return false;
    const chat = this.chat(id);
    chat.sockets.add(ws);
    ws.send(
      JSON.stringify({
        type: 'snapshot',
        events: chat.events,
        live: { text: '', thinking: '' },
        meta: chat.meta,
        status: info.status,
        requests: info.requests ?? [],
        commands: [],
        models: [],
        stats: chat.stats,
        subagents: info.activity?.subagents ?? [],
      }),
    );
    ws.on('close', () => chat.sockets.delete(ws));
    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      this.onMessage(id, chat, msg);
    });
    return true;
  }

  private onMessage(id: string, chat: Chat, msg: Record<string, unknown>): void {
    if (msg.type === 'prompt' && typeof msg.text === 'string' && msg.text.trim()) {
      // 送った指示は UserPromptSubmit hook が積む (端末で打った指示と同じ経路)
      if (!this.pty.prompt(id, msg.text.trim(), true)) this.note(chat, '送れませんでした (確認待ちの間、または Claude が起動していない間は送れません)');
      else if (Array.isArray(msg.images) && msg.images.length > 0) this.note(chat, '画像は CLI セッションには送れません (本文だけ送りました)');
    } else if (msg.type === 'permission' && typeof msg.requestId === 'string' && (msg.decision === 'allow' || msg.decision === 'always' || msg.decision === 'deny')) {
      const tool = this.pty.info(id)?.requests?.find((r) => r.requestId === msg.requestId)?.tool;
      const mode = msg.mode === 'acceptEdits' || msg.mode === 'auto' ? msg.mode : undefined;
      if (tool && this.pty.resolveDecision(id, msg.requestId, msg.decision, validAnswers(msg.answers), mode)) {
        this.push(chat, { kind: 'permission', tool, decision: msg.decision, ts: Date.now() });
      }
    } else if (msg.type === 'interrupt') {
      // Esc は Stop hook を出さないので、区切りはここで積む
      if (this.pty.interrupt(id)) {
        chat.turnEnd = 'interrupted';
        this.schedule(id, chat);
      }
    } else if (msg.type === 'setMode' && typeof msg.mode === 'string') {
      const steps = modeSteps(chat.meta.permissionMode, msg.mode);
      if (steps === null) {
        this.note(chat, 'いまのモードがまだ分かりません (最初の指示の後に切り替えられます)');
        return;
      }
      // TUI は 1 打ずつ処理させる (まとめて書くと 1 つのエスケープ列として読まれうる)
      for (let i = 0; i < steps; i++) setTimeout(() => this.pty.keys(id, '\x1b[Z'), i * 200).unref();
      // shortcut: モード変更は hook に出ないので見込みで表示を進める。次の hook の permission_mode が正す
      chat.meta = { ...chat.meta, permissionMode: msg.mode };
      this.broadcast(chat, { type: 'meta', meta: chat.meta });
    }
  }

  private note(chat: Chat, text: string): void {
    this.push(chat, { kind: 'command_output', text, ts: Date.now() });
  }

  private push(chat: Chat, event: AgentChatEvent): void {
    chat.events.push(event);
    if (chat.events.length > MAX_EVENTS) chat.events.splice(0, chat.events.length - MAX_EVENTS);
    this.broadcast(chat, { type: 'event', event });
  }

  private broadcast(chat: Chat, msg: object): void {
    if (chat.sockets.size === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of chat.sockets) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
    }
  }
}
