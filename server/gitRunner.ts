import { AsyncLocalStorage } from 'node:async_hooks';
import { Worker } from 'node:worker_threads';
import { metrics } from './metrics/index.js';

/**
 * git プロセスの起動をメインスレッドから追い出し、同時起動数を絞る。
 *
 * なぜ必要か (2026-11-19 実測、Windows / Node 24 / 17 repo・22 worktree):
 * - `child_process.spawn` は**呼び出したスレッドを同期でブロックする**。しかも同時に走っている
 *   プロセスが多いほど 1 回の起動が遅くなる。/api/repos が git を 39 本まとめて起動すると、
 *   メインスレッドが 4.8〜8.9 秒止まり、その間 PTY の中継も WebSocket も HTTP も動かなかった
 *   (git 自体は 1 本 65〜90ms で終わっている。完了の通知が停止に巻き込まれていただけ)。
 * - 同じ 39 本を worker thread から起動すると、メインの最大停止は 15ms だった。
 * - 同時数は増やすほど遅い (39 本同時 = 4.9〜9.4 秒、6 本ずつ = 1.6〜2.0 秒)。
 *
 * Worker のソースを文字列で埋め込むのは metrics/watchdog.ts と同じ理由
 * (tsx 実行時は .ts、dist は .js でパスが変わる)。
 */

export interface GitExecRequest {
  cwd: string;
  /** git に渡す引数そのもの (`-c` などの前置も呼び出し側が付ける)。 */
  args: string[];
  env: Record<string, string | undefined>;
  timeoutMs: number;
  /** stdout + stderr の合計がこれを超えたら kill する。 */
  maxBytes: number;
  /** stdin に書いて閉じる内容。省略時は stdin に触らない。 */
  input?: Uint8Array;
}

export interface GitExecResult {
  /** 終了コード。起動失敗・タイムアウト・出力超過のときは null。 */
  code: number | null;
  stdout: Buffer;
  stderr: string;
  failure: 'timeout' | 'overflow' | 'spawn' | null;
  /** failure === 'spawn' のときの理由 (`spawn git ENOENT` など)。 */
  message?: string;
}

export interface GitRunner {
  exec(req: GitExecRequest): Promise<GitExecResult>;
  /** fn の中から呼ばれた exec を「背景」扱いにする (対話操作より後回し)。 */
  background<T>(fn: () => Promise<T>): Promise<T>;
  stats(): { running: number; queued: number; unslotted: number; workerAlive: boolean };
  /** Worker を止める (テストの後始末用)。実行中の要求は reject される。 */
  close(): Promise<void>;
}

/** テストから差し替えるための最小の Worker 面。 */
export interface WorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: WorkerReply) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<unknown>;
  ref(): void;
  unref(): void;
}

export interface WorkerReply {
  id: number;
  failure: GitExecResult['failure'];
  code: number | null;
  message?: string;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

/**
 * 同時に起動してよい git の数。実測では 6〜8 が最速で、4 はやや遅く、12 以上は悪化した
 * (ばらつきが大きく 6 と 8 の差は測定誤差内なので、起動の山が低い 6 を採る)。
 */
const MAX_CONCURRENT = 6;

/**
 * これより長いタイムアウトを指定した呼び出し (fetch / pull / push = git.ts の NETWORK_TIMEOUT) は
 * 枠を消費させず即座に起動する。ネットワーク待ちで数十秒居座るので、枠に数えると
 * push 中に status が止まる。絞りたいのは「同時に起動する数」で、起動後に待っているだけの
 * プロセスではない。
 */
const SLOT_TIMEOUT_MS = 30_000;

/**
 * 最後の git が終わってから Worker を止めるまでの猶予。
 * 待機しているだけの Worker が CPU を 0.2〜0.8% 使う (2026-11-19 実測、10 秒 × 3 回の A/B。
 * metrics/watchdog.ts の 0.4% と同じ現象) ので常駐させない。ポーリング 1 回ぶんの git は
 * この猶予の中で使い回され、次のポーリング (10 秒以上先) までは Worker ごと居なくなる。
 */
const IDLE_STOP_MS = 3_000;

const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');

function join(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

parentPort.on('message', (req) => {
  const out = [];
  const err = [];
  let outBytes = 0;
  let errBytes = 0;
  let settled = false;
  let timer = null;
  let child = null;
  // 決着点は 4 つ (起動失敗 / タイムアウト / 出力超過 / close)。最初の 1 つだけが返事を送る。
  const finish = (failure, code, message) => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    // 自前の Uint8Array に詰め直してから転送する。Buffer はプールを共有していることがあり、
    // そのまま転送するとプールごと切り離してしまう。
    const stdout = join(out, outBytes);
    const stderr = join(err, errBytes);
    parentPort.postMessage({ id: req.id, failure, code, message, stdout, stderr }, [stdout.buffer, stderr.buffer]);
  };
  try {
    child = spawn('git', req.args, { cwd: req.cwd, env: req.env, windowsHide: true });
  } catch (e) {
    finish('spawn', null, e && e.message ? e.message : String(e));
    return;
  }
  timer = setTimeout(() => {
    child.kill();
    finish('timeout', null);
  }, req.timeoutMs);
  const collect = (isErr) => (chunk) => {
    if (settled) return;
    if (outBytes + errBytes + chunk.length > req.maxBytes) {
      child.kill();
      finish('overflow', null);
      return;
    }
    if (isErr) {
      err.push(chunk);
      errBytes += chunk.length;
    } else {
      out.push(chunk);
      outBytes += chunk.length;
    }
  };
  if (child.stdout) child.stdout.on('data', collect(false));
  if (child.stderr) child.stderr.on('data', collect(true));
  // 早期終了 (タイムアウト kill 等) で stdin への write が EPIPE することがあるため無視する
  if (child.stdin) child.stdin.on('error', () => {});
  child.on('error', (e) => finish('spawn', null, e.message));
  child.on('close', (code) => finish(null, code));
  if (req.input && child.stdin) {
    child.stdin.write(req.input);
    child.stdin.end();
  }
});
`;

interface Job {
  req: GitExecRequest;
  resolve: (result: GitExecResult) => void;
  reject: (err: Error) => void;
  /** 同時数の枠を消費するか (ネットワーク系は消費しない)。 */
  slotted: boolean;
  background: boolean;
  queuedAt: number;
}

const waitInteractive = metrics.histogram('git.wait');
const waitBackground = metrics.histogram('git.wait.bg');

export function createGitRunner(opts: {
  maxConcurrent?: number;
  idleStopMs?: number;
  spawnWorker?: () => WorkerLike;
} = {}): GitRunner {
  const maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT;
  const idleStopMs = opts.idleStopMs ?? IDLE_STOP_MS;
  const spawnWorker = opts.spawnWorker ?? (() => new Worker(WORKER_SOURCE, { eval: true }) as unknown as WorkerLike);
  const backgroundScope = new AsyncLocalStorage<true>();

  const interactive: Job[] = [];
  const background: Job[] = [];
  const pending = new Map<number, Job>();
  let running = 0; // 枠を消費している実行中の数
  let nextId = 1;
  let worker: WorkerLike | null = null;
  let idleTimer: NodeJS.Timeout | null = null;

  function ensureWorker(): WorkerLike {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (worker !== null) {
      worker.ref();
      return worker;
    }
    const created = spawnWorker();
    created.on('message', (reply) => onReply(created, reply));
    created.on('error', (err) => onWorkerGone(created, err));
    created.on('exit', () => onWorkerGone(created, null));
    worker = created;
    return created;
  }

  /** Worker が落ちた。待っている要求を全部失敗させ、残りは次の Worker でやり直す。 */
  function onWorkerGone(gone: WorkerLike, err: Error | null): void {
    if (gone !== worker) return; // 自分で止めた Worker、または error → exit の 2 発目
    worker = null;
    const failed = [...pending.values()];
    pending.clear();
    running = 0;
    const reason = new Error(`git ワーカーが異常終了しました${err ? `: ${err.message}` : ''}`);
    for (const job of failed) job.reject(reason);
    pump();
  }

  function onReply(from: WorkerLike, reply: WorkerReply): void {
    if (from !== worker) return;
    const job = pending.get(reply.id);
    if (!job) return;
    pending.delete(reply.id);
    if (job.slotted) running -= 1;
    job.resolve({
      code: reply.code,
      stdout: Buffer.from(reply.stdout.buffer, reply.stdout.byteOffset, reply.stdout.byteLength),
      stderr: Buffer.from(reply.stderr.buffer, reply.stderr.byteOffset, reply.stderr.byteLength).toString('utf8'),
      failure: reply.failure,
      message: reply.message,
    });
    pump();
    scheduleIdleStop();
  }

  function scheduleIdleStop(): void {
    if (pending.size > 0 || worker === null || idleTimer !== null) return;
    // 待機中の Worker と猶予タイマーでプロセスの終了を引き止めない
    worker.unref();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size > 0 || worker === null) return;
      const idle = worker;
      worker = null;
      void idle.terminate();
    }, idleStopMs);
    idleTimer.unref();
  }

  function dispatch(job: Job): void {
    const id = nextId++;
    (job.background ? waitBackground : waitInteractive).observe(performance.now() - job.queuedAt);
    pending.set(id, job);
    try {
      ensureWorker().postMessage({ id, ...job.req });
    } catch (err) {
      pending.delete(id);
      if (job.slotted) running -= 1;
      job.reject(err instanceof Error ? err : new Error(String(err)));
      scheduleIdleStop();
    }
  }

  function pump(): void {
    while (running < maxConcurrent) {
      // 対話操作 (コミット・差分表示など、人が待っている) を背景 (/api/repos の定期更新) より先に出す
      const job = interactive.shift() ?? background.shift();
      if (!job) return;
      running += 1;
      dispatch(job);
    }
  }

  return {
    exec(req) {
      return new Promise<GitExecResult>((resolve, reject) => {
        const job: Job = {
          req,
          resolve,
          reject,
          slotted: req.timeoutMs <= SLOT_TIMEOUT_MS,
          background: backgroundScope.getStore() === true,
          queuedAt: performance.now(),
        };
        if (!job.slotted) {
          dispatch(job);
          return;
        }
        (job.background ? background : interactive).push(job);
        pump();
      });
    },

    background(fn) {
      return backgroundScope.run(true, fn);
    },

    stats() {
      return {
        running,
        queued: interactive.length + background.length,
        unslotted: pending.size - running,
        workerAlive: worker !== null,
      };
    },

    async close() {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      const current = worker;
      worker = null;
      const reason = new Error('git ワーカーを停止しました');
      const abandoned = [...pending.values(), ...interactive.splice(0), ...background.splice(0)];
      pending.clear();
      running = 0;
      for (const job of abandoned) job.reject(reason);
      if (current !== null) await current.terminate();
    },
  };
}

/** サーバー全体で共有する 1 本。 */
export const gitRunner = createGitRunner();
