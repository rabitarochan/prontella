import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as pty from 'node-pty';
import type { WebSocket } from 'ws';
import { envGet, terminalEnv, windowsExecutableCandidates } from './childEnv.js';
import {
  applyClaudeHookEvent,
  clearWork,
  createHookState,
  isClaudeHookPayload,
  subagentList,
  type ClaudeHookState,
  type HookSubagent,
} from './claudeHookState.js';
import { isClaudeSessionId } from './claudeSessionId.js';
import { claudeCommand } from './hooks.js';
import { metrics } from './metrics/index.js';
import { broadcastEvent, registerSnapshotProvider } from './sessionEvents.js';
import { ScreenMirror } from './screenMirror.js';
import { parseResizeMessage } from './termProtocol.js';
import { closedByInterrupt, decisionResponse, settlesDecision } from './ptyDecisions.js';
import { promptBytes } from './timeline/instruct.js';
import { shellIntegrationArgs, shellStateFile, type TerminalRecord } from './terminalRestore.js';
import type { ReportOrigin } from './timeline/store.js';

export type AgentStatus = 'busy' | 'waiting' | 'idle' | 'shell';

// ターミナルから `mori ls` 等を呼べるよう、bin/shim (mori.cmd) を PATH の先頭に足す (source と dist の両方の配置で探す)。
// shim が呼ぶのは MORI_NODE = このサーバーを動かしている node、デスクトップ版なら Mori.exe
// shortcut: Windows だけ。macOS/Linux は npm の `mori` を使う。デスクトップ版を出すときに sh の shim を足す
const CLI_SHIM_DIR =
  process.platform === 'win32'
    ? [path.resolve(import.meta.dirname, '../bin/shim'), path.resolve(import.meta.dirname, '../../bin/shim')].find((dir) =>
        fs.existsSync(path.join(dir, 'mori.cmd')),
      )
    : undefined;

function withCliShim(env: Record<string, string>): Record<string, string> {
  if (!CLI_SHIM_DIR) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
  return { ...env, [key]: `${CLI_SHIM_DIR};${env[key] ?? ''}`, MORI_NODE: process.execPath };
}

// attach 時に再生するスクロールバックの行数 (サーバー側 headless xterm の保持量)。
// クライアント (XTermView) は 5000 行だが、再接続で戻す履歴は 1000 行に絞る:
// シリアライズ量 (= attach の待ち時間) と resize 時の再折り返しコストは保持行数に
// 比例し、5000 行だと 8 セッションの一斉再接続で 2.6 MB / 2.5 秒になった (計測)。
const MIRROR_SCROLLBACK_LINES = 1000;
// spawn 時の PTY サイズ。最初の attach クライアントが fit() で上書きするまでの仮の値。
const INITIAL_COLS = 120;
const INITIAL_ROWS = 32;
const BUSY_HOLD_MS = 3_000; // spinner redraw gap tolerance
// hook セッションが busy のまま無音でいられる上限。超えたら作業状態を捨てて idle に
// 落とす (hook 断で永久 busy に固着させないための保険)。バックグラウンドのサブ
// エージェントは分単位で無音になりうるので、スピナー用の 3 秒とは桁が違う。
const HOOK_STALE_MS = 10 * 60_000;
const ACTIVITY_FLUSH_MS = 250; // activity 変化の broadcastEvent 合体窓
// --resume で起動してから Claude の起動を確認するまでの猶予 (コマンド投入まで約 1 秒 + 起動)。
const RESUME_CLAIM_MS = 30_000;
const CARRY_MAX = 400; // stripped chars carried over to match across chunk splits
const FLUSH_MS = 16; // ws 'data' broadcast coalescing window (~1 frame)
const MAX_PENDING = 64 * 1024; // chars; burst guard — flush immediately past this
const MAX_TITLE_CHARS = 120; // OSC タイトルの上限 (タブに収まらない長さは切る)

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

// DEC private modes worth tracking across scrollback trims: modes that change
// how input is interpreted (bracketed paste, mouse tracking) and thus don't
// self-heal on redraw the way visual state does, plus cursor visibility (25),
// which the client's term.reset() forces back on regardless of prior state.
const TRACKED_MODES = new Set([1, 9, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004]);
// eslint-disable-next-line no-control-regex
const DECSET_RE = /\x1b\[\?([0-9;]+)([hl])/g;

// ConPTY v2 (node-pty 同梱の conpty.dll) は起動直後に端末へ DA1 (Primary Device
// Attributes, `ESC[c`) を投げ、返事が来るまで子プロセスの出力を握ったまま待つ。
// in-box の ConPTY は投げないので、これは v2 に切り替えて初めて出る挙動。
// node-pty 自身は端末ではないので誰も答えず、タイムアウトの約 3 秒がまるごと
// 起動時間に乗る (実測: cmd.exe で 124ms → 3134ms、pwsh で 1.4s → 3.9s。
// 3.1s ±40ms とほぼ一定なのでスキャン等ではなくタイマー)。
// 応答は「VT100 with Advanced Video Option」— xterm.js が返すのと同じ値。
const DA1_QUERY = '\x1b[c';
const DA1_REPLY = '\x1b[?1;2c';

// NOTE: the Claude Code TUI positions text with cursor moves, so after ANSI
// stripping spaces between words are often missing ("shift+tabtocycle").
// Patterns below must tolerate that (\s* instead of literal spaces).
//
// Busy: the spinner glyphs (✢ ✶ ✻ ✽) redraw every ~100ms while working.
// Older versions also printed "(esc to interrupt)".
const BUSY_RE = /esc\s*to\s*interrupt|[✻✶✽✢]/i;
// Waiting: every permission / trust / plan dialog renders a numbered option
// list with a cursor ("❯ 1. Yes"). Plain prose almost never contains it.
const PROMPT_RE = /❯\s*1\.|\(y\/n\)|press\s*enter\s*to\s*continue/i;
// Claude TUI markers: banner text (older versions) or the persistent footer
// ("Model: Fable 5 | Ctx: ..." / "⏵⏵ auto mode on (shift+tab to cycle)"),
// which redraws constantly so detection self-heals even if the banner is missed.
const CLAUDE_UI_RE =
  /claude\s*code|welcome\s*to\s*claude|anthropic|model:[^\n|]{1,40}\|\s*ctx:|shift\+?\s*tab\s*to\s*cycle|⏵⏵/i;
// A PowerShell prompt at the very end of output means we are back in the shell.
const SHELL_RETURN_RE = /(^|\n)PS [^\n]{0,200}> ?$/;

/** End offset of the last match of `re` in `text`, or 0 if no match. */
function lastMatchEnd(text: string, re: RegExp): number {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let end = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(text)) !== null) {
    end = m.index + m[0].length;
    if (m[0].length === 0) g.lastIndex++;
  }
  return end;
}

/** hook 由来の「いま何をしているか」。hook が 1 度も届いていないセッションは null。 */
export interface AgentActivity {
  /** リードが実行中のツールの要約 ("Bash: npm test")。無ければ null。 */
  tool: string | null;
  toolSince: number | null;
  subagents: HookSubagent[];
  /** background_tasks にサブエージェント以外の走行中タスクが載っている。 */
  backgroundTask: boolean;
}

/** SDK セッションが回答待ちにしている許可要求 / AskUserQuestion (タイムラインカードから答えるために /ws/events にも載せる)。 */
export interface SessionRequest {
  requestId: string;
  tool: string;
  input: unknown;
  title: string | null;
  description: string | null;
  canAlways: boolean;
}

export interface SessionInfo {
  id: string;
  cwd: string;
  title: string;
  /** 'pty' = ターミナル (xterm)、'sdk' = Agent SDK チャットセッション */
  kind: 'pty' | 'sdk';
  status: AgentStatus;
  claudeDetected: boolean;
  createdAt: number;
  lastOutputAt: number;
  statusSince: number;
  activity: AgentActivity | null;
  /** GUI のカードから答えられる要求。SDK は全ての許可要求、PTY はリードの許可要求 (子のものは端末のダイアログ)。 */
  requests?: SessionRequest[];
}

/** Aggregate agent status for a set of sessions: most attention-needing wins. */
export function aggregateStatus(
  sessions: SessionInfo[],
): { status: AgentStatus | 'none'; terminalId: string | null } {
  if (sessions.length === 0) return { status: 'none', terminalId: null };
  const order: AgentStatus[] = ['waiting', 'busy', 'idle', 'shell'];
  for (const status of order) {
    const hit = sessions.find((s) => s.status === status);
    if (hit) return { status, terminalId: hit.id };
  }
  return { status: 'shell', terminalId: sessions[0].id };
}

interface Session {
  id: string;
  cwd: string;
  title: string;
  proc: pty.IPty;
  /** 現在の PTY winsize。attach 時の snapshot と resize broadcast で全クライアントへ配る。 */
  cols: number;
  rows: number;
  /** サーバー側の画面の鏡 (headless xterm)。attach 時の snapshot はここからシリアライズする。 */
  mirror: ScreenMirror;
  /** attach 処理中 (snapshot のシリアライズ待ち) のソケットへ後送りする出力。 */
  attaching: Set<string[]>;
  carry: string; // stripped tail carried into the next chunk's pattern scan
  modes: Map<number, boolean>; // last seen state of TRACKED_MODES (true = set/h); unseen modes are absent
  modeCarry: string; // raw tail carried into the next chunk's DECSET_RE scan
  da1Answered: boolean; // ConPTY v2 の起動時 DA1 に一度だけ答えたか
  pending: string; // unflushed 'data' broadcast payload, coalesced within FLUSH_MS
  flushTimer: NodeJS.Timeout | null;
  sockets: Set<WebSocket>;
  status: AgentStatus;
  claudeDetected: boolean;
  lastBusyAt: number;
  lastOutputAt: number;
  createdAt: number;
  statusSince: number;
  exited: boolean;
  /** hook を 1 度でも受けたら生える。非 null = このセッションは hook が権威。 */
  hook: ClaudeHookState | null;
  activityTimer: NodeJS.Timeout | null;
  /** 保留中の PermissionRequest hook。GUI のカード (タイムライン / CLI パネル) から答える */
  decisions: Map<string, { tool: string; input: unknown; suggestions: unknown; respond: (body: object) => void }>;
  /**
   * この端末の Claude が開いている会話の ID。hook の session_id で更新する (/clear で変わる)。
   * 同じ会話を別のタブで二重に開かせないための照合に使う (同時に書くと記録が壊れうる)。
   * Claude が居なければ null。
   */
  claudeSessionId: string | null;
  /**
   * `--resume` で起動した直後の仮の持ち主表示の期限 (0 = 仮ではない)。最初の hook が届くまでは
   * 会話 ID を確かめられないので、起動時に渡した ID を仮に入れておき、期限までに Claude の起動を
   * 確認できなければ (会話が見つからない等で起動に失敗した) 外す。
   */
  resumeClaimUntil: number;
  /** Claude が動いている、または起動を頼んだところ。再起動後に Claude で開き直すかを決める (terminalRestore.ts)。
   *  画面の文言から推測する claudeDetected は使わない (git log の Co-Authored-By 等でも立つ)。 */
  claudeOpen: boolean;
}

/**
 * 実行ファイルとして採用できるか (Windows)。
 *
 * Store アプリ (MSIX) の App Execution Alias — 例 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` —
 * は APPEXECLINK の reparse point で、Node からは `statSync` が EACCES、`existsSync` が
 * false になる (実測: Node 24 / Windows 11)。一方 CreateProcess はこれを解決できる
 * (実測: node-pty から起動して PSVersion 7.6.6)。stat が通らないときは lstat で
 * エントリーの有無だけを見て採用する。
 */
function isWindowsExecutable(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    try {
      return fs.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  }
}

/** PATH / PATHEXT を辿って実行ファイルの実体を探す (Windows)。無ければ null。 */
function findWindowsExecutable(exe: string, env: Record<string, string>): string | null {
  const pathValue = envGet(env, 'PATH') ?? '';
  const pathExt = envGet(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  for (const candidate of windowsExecutableCandidates(exe, pathValue, pathExt)) {
    if (isWindowsExecutable(candidate)) return candidate;
  }
  return null;
}

/** 解決済みの Windows 既定シェル。プロセスで一度だけ決める。 */
let windowsShellCache: { file: string; args: string[] } | null = null;

/**
 * Windows の既定シェル: pwsh (PowerShell 7+) があればそちら、無ければ
 * Windows PowerShell 5.1 (`powershell.exe`) にフォールバックする。
 * `MORI_SHELL` を指定するとそれを優先する (解決できなければ警告して既定へ)。
 *
 * なぜ pwsh を優先するか (2026-09-01 実測):
 * 5.1 に同梱の PSReadLine は 2.0.0 で、予測入力 (Predictive IntelliSense) が
 * 実装されていない (`Set-PSReadLineOption` に `-PredictionSource` が無い)。
 * childEnv.ts で PTY の env を「新規端末相当」に再構成する前は、deck を pwsh から
 * 起動していると PTY が PS7 の PSModulePath を継承し、5.1 が PS7 同梱の
 * PSReadLine 2.4.5 を拾って予測が効いていた — が、これは起動元シェルに依存する
 * 偶然で、素の powershell.exe を開いた状態では元々効かない。
 * PS7 ユーザーにとっての「新規端末」は pwsh なので、env を戻すのではなく
 * シェル側を合わせる。実測: pwsh 7.6.5 / PSReadLine 2.4.5 /
 * PredictionSource=HistoryAndPlugin / InlineView。
 */
function windowsShell(): { file: string; args: string[] } {
  if (windowsShellCache) return windowsShellCache;
  const env = terminalEnv();
  const base = ['-NoLogo'];
  const override = process.env.MORI_SHELL?.trim();
  if (override) {
    // 絶対パス指定と PATH 上の名前指定の両方を受ける
    const resolved = path.isAbsolute(override)
      ? (isWindowsExecutable(override) ? override : null)
      : findWindowsExecutable(override, env);
    if (resolved) {
      windowsShellCache = { file: resolved, args: [...base, ...shellIntegrationArgs(resolved)] };
      return windowsShellCache;
    }
    console.warn(
      `[mori] MORI_SHELL=${override} が見つかりません。既定のシェルを使います。`,
    );
  }
  const pwsh = findWindowsExecutable('pwsh.exe', env);
  const file = pwsh ?? 'powershell.exe';
  windowsShellCache = { file, args: [...base, ...shellIntegrationArgs(file)] };
  return windowsShellCache;
}

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return windowsShell();
  return { file: terminalEnv().SHELL || 'bash', args: [] };
}

/**
 * Windows: node-pty が同梱する conpty.dll (Windows Terminal 1.23 系) を使うかどうか。
 *
 * OS 同梱 (in-box) の ConPTY は、子プロセスの VT を一度テキストバッファに起こしてから
 * その画面スナップショットを再レンダリングして VT に戻す旧世代。node-pty が同梱する
 * conpty.dll は Windows Terminal 1.22 以降の新世代で、子プロセスの VT をそのまま
 * ホスト側のパイプへ流す (素通し)。スクロールの重い出力ほど差が出る。
 * DLL は npm install 時点で node-pty のネイティブモジュールと同じ場所に入っているので、
 * こちらで配置する作業は要らない — フラグを立てるだけで切り替わる。
 *
 * upstream ではまだ EXPERIMENTAL 扱いなので、spawn が落ちたら in-box ConPTY に
 * 落として続行する (conptyDllDisabled をラッチして以降は試さない)。
 * `MORI_CONPTY_DLL=0` で最初から無効化できる。
 */
let conptyDllDisabled =
  process.platform !== 'win32' || process.env.MORI_CONPTY_DLL?.trim() === '0';

function conptyOptions(): { useConptyDll?: true } {
  return conptyDllDisabled ? {} : { useConptyDll: true };
}

/**
 * 起動時ログ用に、どちらの ConPTY を使う設定かを 1 行で返す (Windows 以外は null)。
 *
 * conpty.dll が実際にロードされるのは最初の PTY 起動時なので、これは「使うつもり」の値。
 * spawn に失敗して OS 同梱へ落ちた場合は create() が別途 warn を出す。
 */
export function conptyMode(): string | null {
  if (process.platform !== 'win32') return null;
  return conptyDllDisabled
    ? 'OS 同梱 (in-box)'
    : 'node-pty 同梱 conpty.dll (Windows Terminal 1.23 系)';
}

// ホットパス (onData / flush) 用のカウンターハンドル。取得は起動時 1 回、以後は整数加算のみ。
const M = {
  chunk: metrics.counter('pty.chunk'),
  chunkChars: metrics.counter('pty.chunk.chars'),
  flush: metrics.counter('pty.flush'),
  flushBytes: metrics.counter('pty.flush.bytes'),
  flushUnwatched: metrics.counter('pty.flush.unwatched.bytes'),
  flushBurst: metrics.counter('pty.flush.burst'),
  sendSkipped: metrics.counter('ws.send.skipped', { path: '/ws/term' }),
  resizeChanged: metrics.counter('pty.resize.changed'),
  resizeNoop: metrics.counter('pty.resize.noop'),
  activityPublish: metrics.counter('activity.publish'),
  activityCoalesced: metrics.counter('activity.coalesced'),
  attach: metrics.counter('pty.attach'),
  reattach: metrics.counter('pty.reattach'),
};

export class PtyManager {
  private sessions = new Map<string, Session>();
  private timer: NodeJS.Timeout;

  constructor(private port: number) {
    this.timer = setInterval(() => this.tick(), 1_000);
    this.timer.unref();
    registerSnapshotProvider(() => this.list());
  }

  /** resume: run が 'claude' のとき、その会話の続きとして起動する (呼び出し側が ID の形を確かめておく)。
   *  restore: 再起動の前と同じ端末として作り直すときだけ渡す (terminalRestore.ts)。startIn はシェルを開く
   *  フォルダー (cwd は端末が属する worktree のまま)、prefill は Enter を押さずに打ち込んでおくコマンド。 */
  create(
    cwd: string,
    run?: 'claude' | string,
    resume?: string,
    restore?: { id: string; startIn?: string; prefill?: string },
  ): SessionInfo {
    const id = restore?.id ?? randomUUID().slice(0, 8);
    const resumeId = run === 'claude' && isClaudeSessionId(resume) ? resume : null;
    const shell = defaultShell();
    const options: pty.IWindowsPtyForkOptions = {
      name: 'xterm-256color',
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
      cwd: restore?.startIn ?? cwd,
      // terminalEnv(): deck の process.env ではなく「OS で新規に端末を開いた」環境。
      // deck の起動元シェルの汚染 (NODE_ENV/PORT/NO_COLOR/GIT_EDITOR ...) を持ち込まない。
      // MORI_* は deck-hook.mjs がイベントの届け先とセッションを
      // 特定するための変数。claude 経由でフックの子プロセスまで届く。
      env: withCliShim(
        terminalEnv({
          MORI_PORT: String(this.port),
          MORI_TERM: id,
          // シェル連携 (pwsh) が、いるフォルダーと実行中のコマンドを書く (terminalRestore.ts)
          MORI_SHELL_STATE: shellStateFile(this.port, id),
        }),
      ),
    };
    let proc: pty.IPty;
    try {
      proc = pty.spawn(shell.file, shell.args, { ...options, ...conptyOptions() });
    } catch (err) {
      if (conptyDllDisabled) throw err;
      // 同梱 conpty.dll でのみ落ちるケース (DLL 欠損・環境制約) は in-box に落として続行する。
      conptyDllDisabled = true;
      console.warn(
        `[mori] 同梱 conpty.dll での PTY 起動に失敗しました。OS 同梱の ConPTY に戻します: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      proc = pty.spawn(shell.file, shell.args, options);
    }
    const session: Session = {
      id,
      cwd: path.resolve(cwd),
      title: run ? 'Claude Code' : path.basename(cwd),
      proc,
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
      mirror: new ScreenMirror(INITIAL_COLS, INITIAL_ROWS, MIRROR_SCROLLBACK_LINES),
      attaching: new Set(),
      carry: '',
      modes: new Map(),
      modeCarry: '',
      da1Answered: false,
      pending: '',
      flushTimer: null,
      sockets: new Set(),
      status: 'shell',
      claudeDetected: false,
      lastBusyAt: 0,
      lastOutputAt: Date.now(),
      createdAt: Date.now(),
      statusSince: Date.now(),
      exited: false,
      hook: null,
      activityTimer: null,
      decisions: new Map(),
      claudeSessionId: resumeId,
      resumeClaimUntil: resumeId ? Date.now() + RESUME_CLAIM_MS : 0,
      claudeOpen: run === 'claude',
    };
    this.sessions.set(session.id, session);

    // アプリが OSC 0/2 で名乗ったタイトルを採用する (既定は cwd 名 / 'Claude Code')。
    session.mirror.onTitleChange((title) => this.setTitle(session, title));

    metrics.event('session', { kind: 'pty', open: 1 }, { sid: id, cwd: session.cwd, claude: run === 'claude' });
    proc.onData((data) => this.onData(session, data));
    proc.onExit(() => {
      this.flush(session);
      metrics.event('session', { kind: 'pty', open: 0, ageMs: Date.now() - session.createdAt }, { sid: id });
      if (session.activityTimer) clearTimeout(session.activityTimer);
      session.activityTimer = null;
      session.exited = true;
      for (const held of session.decisions.values()) held.respond({});
      session.decisions.clear();
      this.broadcast(session, { type: 'exit' });
      for (const ws of session.sockets) ws.close();
      session.mirror.dispose();
      this.sessions.delete(session.id);
      broadcastEvent({ type: 'removed', id: session.id });
      // 閉じた端末は作り直さない。サーバーが落ちたときはここまで来ないので、状態は残る
      try {
        fs.rmSync(shellStateFile(this.port, id), { force: true });
      } catch {
        // 消せなくても、次の起動の掃除で消える
      }
    });

    // "claude" は hooks 設定つきの完全なコマンドラインに展開して実行する。prefill は打ち込むだけ
    const typed = run ? (run === 'claude' ? claudeCommand(this.port, resumeId ?? undefined) : run) + '\r' : restore?.prefill;
    if (typed) {
      // Let the shell finish initializing before injecting the command, so it
      // lands on a ready prompt across PowerShell / bash / zsh.
      setTimeout(() => {
        if (!session.exited) proc.write(typed);
      }, process.platform === 'win32' ? 1_200 : 400);
    }
    broadcastEvent({ type: 'session', session: this.toInfo(session) });
    return this.toInfo(session);
  }

  attach(id: string, ws: WebSocket): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    // snapshot は headless xterm のシリアライズで、write キューが掃けるのを待つ
    // (非同期)。その間に届いた出力は `queued` に積み、snapshot の直後に順番どおり
    // 送ってからライブ配信 (session.sockets) へ加える。こうすると新しいソケットは
    // 出力を「snapshot 経由で 1 回」か「後送り経由で 1 回」のどちらかで必ず 1 回
    // だけ受け取る (snapshot 前の pending はここで flush して既存ソケットへ流す)。
    this.flush(session);
    M.attach.add();
    if (session.sockets.size > 0) M.reattach.add();
    const queued: string[] = [];
    session.attaching.add(queued);
    const endSnapshot = metrics.startSpan('mirror.snapshot');
    session.mirror.snapshot((screen) => {
      endSnapshot({ bytes: screen.length, lines: session.mirror.stats().lines });
      session.attaching.delete(queued);
      if (ws.readyState !== ws.OPEN) return;
      // serialize は DEC モードも書き出すが、追跡中のモード (bracketed paste・マウス・
      // カーソル可視) は明示的に前置しておく。クライアントは reset() してから再生する
      // ので、既定 on のモードの "off" も含めて送る必要がある。冪等なので二重でも無害。
      const prefix = [...session.modes.entries()]
        .sort(([a], [b]) => a - b)
        .map(([mode, on]) => `\x1b[?${mode}${on ? 'h' : 'l'}`)
        .join('');
      // cols/rows: 非アクティブなページ (フォーカスのないタブ/ウィンドウ) は自分の
      // 寸法を主張せず、この値に格子を合わせて鏡写しする (client XTermView)。
      // viewers: 見ているソケットの数。譲り合いは複数ページで開いたときの調停なので、
      // 1 なら譲る相手がいない = フォーカスが無くても自分の枠に合わせてよい
      // (これが無いと、フォーカスを外している間に枠が変わっても fit が走らず、
      // 追従側のフォント調整は拡大できないため小さい格子が残る)。
      // 自分自身をまだ sockets に入れていないので +1 する。
      ws.send(
        JSON.stringify({
          type: 'snapshot',
          data: prefix + screen,
          cols: session.cols,
          rows: session.rows,
          viewers: session.sockets.size + 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'status', status: session.status }));
      if (queued.length > 0) ws.send(Buffer.from(queued.join(''), 'utf8'), { binary: true });
      if (!session.exited) {
        session.sockets.add(ws);
        this.broadcastViewers(session);
      }
    });
    ws.on('message', (raw) => {
      let msg: { type: string; data?: string; cols?: unknown; rows?: unknown };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (session.exited) return;
      if (msg.type === 'input' && typeof msg.data === 'string') {
        // Answering a dialog leaves "waiting"; the next spinner frame promotes
        // to busy again, otherwise the session settles on idle.
        // hook セッションでは撃たない: 次の hook イベントが正しい状態を運ぶので、
        // ここで idle に落とすと走行中のサブエージェントを消してしまう。
        if (session.status === 'waiting' && !session.hook) this.setStatus(session, 'idle');
        session.proc.write(msg.data);
      } else if (msg.type === 'resize') {
        const size = parseResizeMessage(msg);
        if (size) this.resizePty(session, size.cols, size.rows);
      }
    });
    ws.on('close', () => {
      session.sockets.delete(ws);
      session.attaching.delete(queued);
      // 残った側が「自分しか見ていない」に戻ったことを知る必要がある
      this.broadcastViewers(session);
    });
    return true;
  }

  /** 見ているソケットの数を配る。クライアントは 1 なら常に自分の枠を主張してよい。 */
  private broadcastViewers(session: Session): void {
    this.broadcast(session, { type: 'viewers', count: session.sockets.size });
  }

  /**
   * PTY の winsize は 1 つしかない (last-write-wins)。サイズが変わるときは
   * `proc.resize` の**前に**全 attach ソケットへ新サイズを流す — 追従側の
   * クライアントが格子を合わせてから TUI の再描画出力を受け取れるように。
   * 同サイズでも `proc.resize` は呼ぶ (再接続時に同じ値を送り直す既存挙動を維持)。
   */
  private resizePty(session: Session, cols: number, rows: number): void {
    const changed = cols !== session.cols || rows !== session.rows;
    if (changed) M.resizeChanged.add();
    else M.resizeNoop.add();
    session.cols = cols;
    session.rows = rows;
    session.mirror.resize(cols, rows);
    if (changed) this.broadcast(session, { type: 'resize', cols, rows });
    try {
      session.proc.resize(cols, rows);
    } catch {
      // resize can race with exit
    }
  }

  /**
   * Claude Code の hook イベントを反映する (HTTP hook からの POST)。
   *
   * 状態の決定は claudeHookState.ts の純関数に委ねる。ここは「どのセッションか」を
   * 引き当てて、返ってきたステータスと表示内容を配信するだけ。
   *
   * hook を 1 度でも受けたセッションは **hook が権威**になり、TUI ヒューリスティック
   * (スピナー/ダイアログ検出と 3 秒タイムアウト) をステータス決定から降ろす。
   * ヒューリスティックはサブエージェントの走行を知らないので、長時間ツールや
   * バックグラウンドの子を「待ち」に落としてしまうため。
   */
  applyHookEvent(id: string, payload: Record<string, unknown>): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    // hook として解釈できない本文でセッションを hook 権威に切り替えない
    // (切り替えるとヒューリスティックが降り、ゴミ POST 1 発で検知を殺せる)。
    if (!isClaudeHookPayload(payload)) return false;
    // サーバーが落ちて終わらされた Claude は、起動し直したサーバーへ SessionEnd を送ってくる (2026-12-16 実測)。端末は
    // 同じ id で作り直してあるので、これから起動する Claude の終了と取り違えない
    if (payload.hook_event_name === 'SessionEnd' && !session.claudeDetected) return false;
    if (!session.hook) session.hook = createHookState(Date.now());
    session.claudeDetected = true;
    session.claudeOpen = true;
    // 開いている会話。子 (サブエージェント) のイベントも親と同じ session_id を運ぶ
    if (isClaudeSessionId(payload.session_id)) {
      session.claudeSessionId = payload.session_id;
      session.resumeClaimUntil = 0;
    }
    const { status, changed } = applyClaudeHookEvent(session.hook, payload, Date.now());
    if (status === 'shell') {
      session.claudeDetected = false;
      session.hook = null;
      session.claudeOpen = false;
      session.claudeSessionId = null;
      this.setStatus(session, 'shell');
      return true;
    }
    // 端末側で答えられたダイアログの保留を解く (接続は切れないので、こちらから空の応答で閉じる)
    for (const [requestId, held] of session.decisions) {
      if (!settlesDecision(payload, held.tool)) continue;
      session.decisions.delete(requestId);
      held.respond({});
      this.scheduleActivityPublish(session);
    }
    if (status === 'busy') session.lastBusyAt = Date.now();
    if (status) this.setStatus(session, status);
    // ステータスが据え置きでもツール/サブエージェントは動く。status 側の早期 return に
    // 巻き込まれないよう、表示内容の変化は別経路で配信する。
    if (changed) this.scheduleActivityPublish(session);
    return true;
  }

  /**
   * AskUserQuestion / ExitPlanMode の PermissionRequest hook を保留し、タイムラインカードに出す。
   * 保留しない (対象外・未知の term) なら null — 呼び出し側は空の応答を返す。
   * 戻り値は「接続が切れた (端末側で Esc)」ときに呼ぶ取り消し関数。
   */
  holdDecision(id: string, payload: Record<string, unknown>, respond: (body: object) => void): (() => void) | null {
    const session = this.sessions.get(id);
    const tool = payload.tool_name;
    if (!session || session.exited || !isClaudeHookPayload(payload)) return null;
    // 子 (サブエージェント) の許可要求は未計測なので保留しない (端末のダイアログのまま)
    if (payload.hook_event_name !== 'PermissionRequest' || payload.agent_id || typeof tool !== 'string') return null;
    const requestId = randomUUID();
    session.decisions.set(requestId, { tool, input: payload.tool_input, suggestions: payload.permission_suggestions, respond });
    this.scheduleActivityPublish(session);
    const heldAt = Date.now();
    return () => {
      if (!session.decisions.delete(requestId)) return; // 応答済み
      this.scheduleActivityPublish(session);
      if (closedByInterrupt(Date.now() - heldAt)) this.endTurn(session);
    };
  }

  /** Esc はターンを中断するが Stop を出さない (実測)。放っておくと「確認待ち」「実行中」のまま
   *  固着するので、リードの Stop と同じ扱いにする (走行中の子が残っていれば busy を保つ)。 */
  private endTurn(session: Session): void {
    if (!session.hook || session.exited) return;
    const { status } = applyClaudeHookEvent(session.hook, { hook_event_name: 'Stop' }, Date.now());
    if (status && status !== 'shell') this.setStatus(session, status);
    this.scheduleActivityPublish(session);
  }

  /** CLI パネルの停止ボタン: 実行中のターンを Esc で中断する。 */
  interrupt(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited || !session.claudeDetected || session.status !== 'busy') return false;
    session.proc.write('\x1b');
    this.endTurn(session);
    return true;
  }

  /** タイムラインカードからの回答。保留中の hook に応答して決着させる。未知の要求は false。 */
  resolveDecision(
    id: string,
    requestId: string,
    decision: 'allow' | 'always' | 'deny',
    answers?: Record<string, string>,
    mode?: 'acceptEdits' | 'auto',
    message?: string,
  ): boolean {
    const session = this.sessions.get(id);
    const held = session?.decisions.get(requestId);
    if (!session || !held) return false;
    session.decisions.delete(requestId);
    held.respond(decisionResponse(held.tool, held.input, decision, answers, mode, message, held.suggestions));
    this.scheduleActivityPublish(session);
    return true;
  }

  /**
   * 端末が名乗ったタイトルを反映する。TUI は進捗をタイトルに出して高頻度で
   * 書き換えるので、配信は activity と同じ窓で合体させる。
   */
  private setTitle(session: Session, raw: string): void {
    const title = raw.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE_CHARS);
    if (!title || title === session.title || session.exited) return;
    session.title = title;
    this.scheduleActivityPublish(session);
  }

  /**
   * activity 変化の配信。1 ツールにつき Pre/Post の 2 発 × サブエージェント本数
   * まで増えるので、短い窓で合体させてから 1 回だけ流す。
   */
  private scheduleActivityPublish(session: Session): void {
    if (session.activityTimer) {
      M.activityCoalesced.add();
      return;
    }
    session.activityTimer = setTimeout(() => {
      session.activityTimer = null;
      if (session.exited) return;
      M.activityPublish.add();
      broadcastEvent({ type: 'session', session: this.toInfo(session) });
    }, ACTIVITY_FLUSH_MS);
    session.activityTimer.unref();
  }

  kill(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.proc.kill();
    return true;
  }

  list(cwd?: string): SessionInfo[] {
    const all = [...this.sessions.values()].map((s) => this.toInfo(s));
    if (!cwd) return all;
    const target = normalizePath(cwd);
    return all.filter((s) => normalizePath(s.cwd) === target);
  }

  /** GUI からの指示。idle の Claude にだけ流す (waiting / 素のシェルには打たない)。
   *  whileBusy: 実行中にも打つ — 打った時点でキューに入り、同じターンで処理される (実測)。 */
  prompt(id: string, text: string, whileBusy = false): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited || !(session.status === 'idle' || (whileBusy && session.status === 'busy' && session.claudeDetected))) return false;
    session.proc.write(promptBytes(text, session.modes.get(2004) === true));
    return true;
  }

  /** CLI (`mori send`): 待機中の Claude と素のシェルに 1 行打って Enter。実行中・確認待ちの Claude には打たない。 */
  send(id: string, text: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited || !(session.status === 'idle' || session.status === 'shell')) return false;
    session.proc.write(promptBytes(text, session.modes.get(2004) === true));
    return true;
  }

  /** CLI (`mori read`): 画面の末尾 lines 行 (既定は画面の高さ) のテキスト。未知の id は false。 */
  screenText(id: string, lines: number | undefined, cb: (text: string) => void): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited) return false;
    session.mirror.text(lines ?? session.rows, cb);
    return true;
  }

  /** CLI パネルからのキー入力 (Esc / Shift+Tab)。Claude の TUI が居るときだけ打つ。 */
  keys(id: string, data: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited || !session.claudeDetected) return false;
    session.proc.write(data);
    return true;
  }

  /** 再起動のあとに作り直すための一覧 (terminalRestore.ts)。 */
  records(): TerminalRecord[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      cwd: s.cwd,
      claude: s.claudeOpen,
      conversation: s.claudeSessionId,
    }));
  }

  /** 会話 `claudeSessionId` を開いている端末。無ければ null。 */
  findByClaudeSession(claudeSessionId: string): SessionInfo | null {
    for (const session of this.sessions.values()) {
      if (!session.exited && session.claudeSessionId === claudeSessionId) return this.toInfo(session);
    }
    return null;
  }

  /** CLI パネル (ptyChat.ts) 用: セッションの現況。未知の id は null。 */
  info(id: string): SessionInfo | null {
    const session = this.sessions.get(id);
    return session && !session.exited ? this.toInfo(session) : null;
  }

  /** タイムラインの収集 (timeline/capture.ts) 用: 投稿元と「ターンが終わったか」。未知の id は null。
   *  最後の本文の直後に Claude が終了した (shell に戻った) 場合も、ターンは終わっている。 */
  originOf(id: string): (ReportOrigin & { idle: boolean }) | null {
    const session = this.sessions.get(id);
    return session && !session.exited ? { cwd: session.cwd, kind: 'pty', title: session.title, idle: session.status === 'idle' || session.status === 'shell' } : null;
  }

  /** メトリクスのスナップショット用 (数値のみ)。 */
  stats(): Record<string, number> {
    let sockets = 0;
    let mirrorLines = 0;
    let mirrorLinesMax = 0;
    let pendingChars = 0;
    let pendingCharsMax = 0;
    let attaching = 0;
    for (const s of this.sessions.values()) {
      sockets += s.sockets.size;
      const lines = s.mirror.stats().lines;
      mirrorLines += lines;
      if (lines > mirrorLinesMax) mirrorLinesMax = lines;
      pendingChars += s.pending.length;
      if (s.pending.length > pendingCharsMax) pendingCharsMax = s.pending.length;
      attaching += s.attaching.size;
    }
    return {
      ptySessions: this.sessions.size,
      ptySockets: sockets,
      mirrorLines,
      mirrorLinesMax,
      pendingChars,
      pendingCharsMax,
      attaching,
    };
  }

  /** Aggregate agent status for a worktree path: most attention-needing wins. */
  statusFor(cwd: string): { status: AgentStatus | 'none'; terminalId: string | null } {
    return aggregateStatus(this.list(cwd));
  }

  private onData(session: Session, data: string): void {
    session.lastOutputAt = Date.now();

    // DA1 に答えて ConPTY v2 の起動待ちを解く (DA1_QUERY のコメント参照)。
    // **サーバーが必ず答える**: クライアントの attach 待ちにすると、attach が
    // クエリーより先か後かで 3 秒待つかどうかが変わり、起動時間が 1.7〜6.4 秒に
    // ばらついた (実測)。attach 済みでも xterm.js に頼らない。
    // 代わりにクエリー自体を中継から取り除く — これをそのまま流すと xterm.js も
    // DA1 に答え、二重応答の `ESC[?1;2c` がシェルの入力として打ち込まれる。
    // 端末への問い合わせであって表示内容ではないので、落として困るものはない。
    if (!session.da1Answered && data.includes(DA1_QUERY)) {
      session.da1Answered = true;
      session.proc.write(DA1_REPLY);
      data = data.replace(DA1_QUERY, '');
    }

    M.chunk.add();
    M.chunkChars.add(data.length);
    session.mirror.write(data);
    for (const queue of session.attaching) queue.push(data);
    session.pending += data;
    if (session.pending.length > MAX_PENDING) {
      // Burst guard: flush immediately rather than let pending (and latency) grow unbounded.
      M.flushBurst.add();
      this.flush(session);
    } else if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => this.flush(session), FLUSH_MS);
      session.flushTimer.unref();
    }

    // Track DEC private mode changes (raw, unstripped) so a reattach can replay
    // them even after the sequence itself has scrolled out of `scrollback`.
    // Scanning modeCarry + data re-covers the carried tail, but that's safe:
    // set/reset assignments are idempotent and the carry precedes the new
    // chunk, so re-applying it can't change the final state or its order.
    const modeScan = session.modeCarry + data;
    let modeMatch: RegExpExecArray | null;
    DECSET_RE.lastIndex = 0;
    while ((modeMatch = DECSET_RE.exec(modeScan)) !== null) {
      const on = modeMatch[2] === 'h';
      for (const param of modeMatch[1].split(';')) {
        const n = Number(param);
        if (TRACKED_MODES.has(n)) session.modes.set(n, on);
      }
    }
    session.modeCarry = modeScan.slice(-64);

    // Scan carry + new chunk so phrases split across chunk boundaries still match.
    const scan = session.carry + data.replace(ANSI_RE, '');

    if (!session.claudeDetected && CLAUDE_UI_RE.test(scan)) {
      session.claudeDetected = true;
      if (session.status === 'shell') this.setStatus(session, 'idle');
    }

    // The signal that appears LATER in the stream wins: a dialog drawn after
    // the last spinner frame means "waiting", a spinner frame after a dialog
    // means the question was answered and work resumed.
    const busyEnd = lastMatchEnd(scan, BUSY_RE);
    const promptEnd = session.claudeDetected ? lastMatchEnd(scan, PROMPT_RE) : 0;
    // hook が権威のセッションでは、スピナー/ダイアログからステータスを決めない。
    // PROMPT_RE ("❯ 1." 等) はエージェントの出力本文にも当たり、実行中を誤って
    // waiting に落とす。シェル復帰の検出だけは残す (プロセスが消えた事実は
    // hook からは分からないため)。
    const heuristicOwnsStatus = session.hook === null;
    if (heuristicOwnsStatus && promptEnd > busyEnd) {
      this.setStatus(session, 'waiting');
    } else if (heuristicOwnsStatus && busyEnd > 0) {
      session.lastBusyAt = Date.now();
      session.claudeDetected = true; // a spinner implies an agent TUI
      this.setStatus(session, 'busy');
    } else if (
      session.claudeDetected &&
      // hook セッションは busy 中でも見る: claude が SessionEnd を出せずに落ちた場合
      // (クラッシュ・強制終了)、これを塞ぐと stale ガードの 10 分間 busy に居座る。
      (session.status !== 'busy' || session.hook !== null) &&
      SHELL_RETURN_RE.test(scan)
    ) {
      // Claude exited and the shell prompt is back. If this is a false hit
      // (prompt-like text inside Claude output), the footer redraw re-detects.
      session.claudeDetected = false;
      session.hook = null;
      session.claudeOpen = false;
      // 誤検知でも次の hook が ID を入れ直す
      session.claudeSessionId = null;
      this.setStatus(session, 'shell');
    }

    // Trim past the last match so stale text cannot re-trigger on the next chunk.
    session.carry = scan.slice(Math.max(busyEnd, promptEnd, scan.length - CARRY_MAX));
  }

  private tick(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (session.resumeClaimUntil !== 0 && now > session.resumeClaimUntil) {
        // --resume で起動したのに Claude が現れなかった (会話が見つからない等)。仮の持ち主表示を外す
        if (!session.claudeDetected) session.claudeSessionId = null;
        session.resumeClaimUntil = 0;
      }
      if (session.status !== 'busy') continue;
      if (session.hook) {
        // hook が権威のセッションは 3 秒のスピナー猶予では降格させない
        // (バックグラウンドのサブエージェントは分単位で無音になる)。
        // 代わりに、hook も PTY 出力も長時間途絶えたときだけ作業状態を捨てる。
        const quietFor = now - Math.max(session.hook.lastEventAt, session.lastOutputAt);
        if (quietFor > HOOK_STALE_MS) {
          clearWork(session.hook);
          this.setStatus(session, 'idle');
          this.scheduleActivityPublish(session);
        }
        continue;
      }
      if (now - session.lastBusyAt > BUSY_HOLD_MS) {
        this.setStatus(session, session.claudeDetected ? 'idle' : 'shell');
      }
    }
  }

  private setStatus(session: Session, status: AgentStatus): void {
    if (session.status === status) return;
    session.status = status;
    session.statusSince = Date.now();
    this.broadcast(session, { type: 'status', status });
    broadcastEvent({ type: 'session', session: this.toInfo(session) });
  }

  /** Flushes coalesced 'data' output for a session, cancelling any pending timer. */
  private flush(session: Session): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (session.pending) {
      // PTY 出力はバイナリフレームで流す。JSON だと制御文字のエスケープ (ESC 等) で
      // 膨らみ、クライアントは文字列をパースしてから xterm へ渡すが、バイナリなら
      // xterm が UTF-8 のバイト列を直接受ける (client/src/lib/liveSocket.ts の onBinary)。
      const payload = Buffer.from(session.pending, 'utf8');
      M.flush.add();
      M.flushBytes.add(payload.length);
      // 誰も見ていないセッションの出力をエンコードして流す分は「ムダな処理」の候補
      if (session.sockets.size === 0) M.flushUnwatched.add(payload.length);
      this.broadcastBinary(session, payload);
      session.pending = '';
    }
  }

  private broadcast(session: Session, msg: object): void {
    const payload = JSON.stringify(msg);
    for (const ws of session.sockets) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
      else M.sendSkipped.add();
    }
  }

  private broadcastBinary(session: Session, payload: Buffer): void {
    for (const ws of session.sockets) {
      if (ws.readyState === ws.OPEN) ws.send(payload, { binary: true });
      else M.sendSkipped.add();
    }
  }

  private toInfo(session: Session): SessionInfo {
    return {
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      kind: 'pty',
      status: session.status,
      claudeDetected: session.claudeDetected,
      createdAt: session.createdAt,
      lastOutputAt: session.lastOutputAt,
      statusSince: session.statusSince,
      activity: session.hook
        ? {
            tool: session.hook.tool ? session.hook.tool.detail : null,
            toolSince: session.hook.tool ? session.hook.tool.since : null,
            subagents: subagentList(session.hook),
            backgroundTask: session.hook.runningBackgroundTask,
          }
        : null,
      ...(session.decisions.size > 0
        ? {
            requests: [...session.decisions].map(([requestId, d]) => ({
              requestId,
              tool: d.tool,
              input: d.input,
              title: null,
              description: null,
              canAlways: d.tool !== 'AskUserQuestion' && d.tool !== 'ExitPlanMode' && Array.isArray(d.suggestions) && d.suggestions.length > 0,
            })),
          }
        : {}),
    };
  }
}

export function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const homeDir = os.homedir();
