import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitRunner, type GitExecRequest, type GitRunner, type WorkerLike, type WorkerReply } from './gitRunner.js';

const request = (over: Partial<GitExecRequest> = {}): GitExecRequest => ({
  cwd: os.tmpdir(),
  args: ['--version'],
  env: process.env,
  timeoutMs: 20_000,
  maxBytes: 1024 * 1024,
  ...over,
});

describe('gitRunner: 実 Worker で実 git を起動する', () => {
  let runner: GitRunner;
  let dir: string | null = null;
  afterEach(async () => {
    await runner.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('成功: 終了コード 0 と stdout を返す', async () => {
    runner = createGitRunner();
    const result = await runner.exec(request());
    expect(result).toMatchObject({ code: 0, failure: null, stderr: '' });
    expect(result.stdout.toString('utf8')).toMatch(/^git version /);
  });

  it('失敗: 終了コードと stderr を返す (例外にはしない — 文言を決めるのは呼び出し側)', async () => {
    runner = createGitRunner();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontella-gitrunner-'));
    const result = await runner.exec(request({ cwd: dir, args: ['status'] }));
    expect(result.failure).toBeNull();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not a git repository/i);
  });

  it('input を stdin に書いて閉じる', async () => {
    runner = createGitRunner();
    const result = await runner.exec(request({ args: ['hash-object', '--stdin'], input: Buffer.from('hello\n') }));
    expect(result.code).toBe(0);
    expect(result.stdout.toString('utf8').trim()).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('タイムアウト: stdin を待ち続ける git を止めて failure=timeout で返す', async () => {
    runner = createGitRunner();
    // input を渡さないので stdin は開いたまま = hash-object は永久に待つ
    const result = await runner.exec(request({ args: ['hash-object', '--stdin'], timeoutMs: 300 }));
    expect(result).toMatchObject({ failure: 'timeout', code: null });
  });

  it('出力が上限を超えたら failure=overflow で返す', async () => {
    runner = createGitRunner();
    const result = await runner.exec(request({ maxBytes: 5 }));
    expect(result).toMatchObject({ failure: 'overflow', code: null });
  });

  it('起動できない (cwd が無い) なら failure=spawn と理由を返す', async () => {
    runner = createGitRunner();
    const result = await runner.exec(request({ cwd: path.join(os.tmpdir(), 'prontella-no-such-dir-7f3a') }));
    expect(result.failure).toBe('spawn');
    expect(result.message).toBeTruthy();
  });

  it('git が走っていない間は Worker を止め、次の要求で起動し直す', async () => {
    runner = createGitRunner({ idleStopMs: 30 });
    await runner.exec(request());
    expect(runner.stats().workerAlive).toBe(true);
    await vi.waitFor(() => expect(runner.stats().workerAlive).toBe(false), { timeout: 2_000 });
    const again = await runner.exec(request());
    expect(again.code).toBe(0);
  });

  it('並行に投げた要求がそれぞれ自分の結果を受け取る', async () => {
    runner = createGitRunner({ maxConcurrent: 3 });
    const inputs = Array.from({ length: 8 }, (_, i) => `blob ${i}\n`);
    const results = await Promise.all(
      inputs.map((text) => runner.exec(request({ args: ['hash-object', '--stdin'], input: Buffer.from(text) }))),
    );
    const hashes = results.map((r) => r.stdout.toString('utf8').trim());
    expect(new Set(hashes).size).toBe(8); // 取り違えていれば重複する
    expect(results.every((r) => r.code === 0)).toBe(true);
  });
});

/** postMessage を記録するだけの Worker。応答とクラッシュはテストが手で起こす。 */
class FakeWorker implements WorkerLike {
  sent: Array<{ id: number; args: string[] }> = [];
  terminated = false;
  private onMessage: Array<(reply: WorkerReply) => void> = [];
  private onError: Array<(err: Error) => void> = [];
  private onExit: Array<(code: number) => void> = [];

  postMessage(message: unknown): void {
    this.sent.push(message as { id: number; args: string[] });
  }
  on(event: 'message' | 'error' | 'exit', listener: never): unknown {
    if (event === 'message') this.onMessage.push(listener);
    else if (event === 'error') this.onError.push(listener);
    else this.onExit.push(listener);
    return this;
  }
  terminate(): Promise<unknown> {
    this.terminated = true;
    return Promise.resolve(0);
  }
  ref(): void {}
  unref(): void {}

  reply(id: number): void {
    for (const cb of this.onMessage) {
      cb({ id, failure: null, code: 0, stdout: new Uint8Array(), stderr: new Uint8Array() });
    }
  }
  crash(): void {
    for (const cb of this.onError) cb(new Error('boom'));
    for (const cb of this.onExit) cb(1);
  }
  /** 送られた順の、引数の先頭 (テストが付けた名前)。 */
  names(): string[] {
    return this.sent.map((m) => m.args[0]);
  }
  idOf(name: string): number {
    const hit = this.sent.find((m) => m.args[0] === name);
    if (!hit) throw new Error(`not dispatched: ${name}`);
    return hit.id;
  }
}

function fakeRunner(maxConcurrent: number) {
  const workers: FakeWorker[] = [];
  const runner = createGitRunner({
    maxConcurrent,
    idleStopMs: 1_000_000,
    spawnWorker: () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
  });
  const run = (name: string, over: Partial<GitExecRequest> = {}) => runner.exec(request({ args: [name], ...over }));
  return { runner, workers, run };
}

describe('gitRunner: 同時数と順番', () => {
  it('同時に起動するのは maxConcurrent 本まで。終わるたびに次を出す', async () => {
    const { runner, workers, run } = fakeRunner(2);
    const all = ['a', 'b', 'c', 'd'].map((n) => run(n));
    const w = workers[0];
    expect(w.names()).toEqual(['a', 'b']);
    expect(runner.stats()).toMatchObject({ running: 2, queued: 2 });

    w.reply(w.idOf('a'));
    expect(w.names()).toEqual(['a', 'b', 'c']);
    w.reply(w.idOf('b'));
    w.reply(w.idOf('c'));
    w.reply(w.idOf('d'));
    await Promise.all(all);
    expect(runner.stats()).toMatchObject({ running: 0, queued: 0 });
  });

  it('背景の要求は、後から来た対話操作に順番を譲る', async () => {
    const { runner, workers, run } = fakeRunner(1);
    const first = run('running');
    const bg1 = runner.background(() => run('bg1'));
    const bg2 = runner.background(() => run('bg2'));
    const user = run('user'); // 背景 2 本より後に来た
    const w = workers[0];
    expect(w.names()).toEqual(['running']);

    w.reply(w.idOf('running'));
    expect(w.names()).toEqual(['running', 'user']);
    w.reply(w.idOf('user'));
    expect(w.names()).toEqual(['running', 'user', 'bg1']);
    w.reply(w.idOf('bg1'));
    w.reply(w.idOf('bg2'));
    await Promise.all([first, bg1, bg2, user]);
  });

  it('background の中で await を挟んだ後の要求も背景扱いになる', async () => {
    const { runner, workers, run } = fakeRunner(1);
    const first = run('running');
    const bg = runner.background(async () => {
      await Promise.resolve();
      return run('bg-after-await');
    });
    await Promise.resolve();
    await Promise.resolve();
    const user = run('user');
    const w = workers[0];
    w.reply(w.idOf('running'));
    expect(w.names()).toEqual(['running', 'user']);
    w.reply(w.idOf('user'));
    w.reply(w.idOf('bg-after-await'));
    await Promise.all([first, bg, user]);
  });

  it('タイムアウトの長い要求 (fetch / push) は枠が埋まっていても即座に出し、枠も消費しない', async () => {
    const { runner, workers, run } = fakeRunner(1);
    const first = run('status');
    const queued = run('queued');
    const push = run('push', { timeoutMs: 120_000 });
    const w = workers[0];
    expect(w.names()).toEqual(['status', 'push']);
    expect(runner.stats()).toMatchObject({ running: 1, queued: 1, unslotted: 1 });

    w.reply(w.idOf('push')); // push が終わっても枠は空かない (元々使っていない)
    expect(w.names()).toEqual(['status', 'push']);
    w.reply(w.idOf('status'));
    expect(w.names()).toEqual(['status', 'push', 'queued']);
    w.reply(w.idOf('queued'));
    await Promise.all([first, queued, push]);
  });

  it('タイムアウトがちょうど 30 秒の要求は枠を使う (境界)', async () => {
    const { workers, run } = fakeRunner(1);
    void run('a', { timeoutMs: 30_000 });
    void run('b', { timeoutMs: 30_000 });
    expect(workers[0].names()).toEqual(['a']);
  });

  it('Worker が落ちたら実行中の要求は失敗し、待っていた要求は新しい Worker で実行される', async () => {
    const { workers, run } = fakeRunner(1);
    const running = run('running');
    const waiting = run('waiting');
    workers[0].crash();

    await expect(running).rejects.toThrow(/異常終了/);
    expect(workers).toHaveLength(2);
    expect(workers[1].names()).toEqual(['waiting']);
    workers[1].reply(workers[1].idOf('waiting'));
    await expect(waiting).resolves.toMatchObject({ code: 0 });
  });

  it('落ちた Worker から遅れて届いた返事は無視する', async () => {
    const { workers, run } = fakeRunner(1);
    const running = run('running');
    const id = workers[0].idOf('running');
    workers[0].crash();
    await expect(running).rejects.toThrow();
    const next = run('next');
    workers[0].reply(id); // 古い Worker の返事 — 新しい要求を解決してはいけない
    workers[0].reply(workers[1].idOf('next'));
    let settled = false;
    void next.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    workers[1].reply(workers[1].idOf('next'));
    await next;
  });

  it('全部終わって猶予が過ぎたら Worker を止める。猶予の間に来た要求は同じ Worker を使う', async () => {
    vi.useFakeTimers();
    try {
      const workers: FakeWorker[] = [];
      const runner = createGitRunner({
        maxConcurrent: 2,
        idleStopMs: 3_000,
        spawnWorker: () => {
          const w = new FakeWorker();
          workers.push(w);
          return w;
        },
      });
      const a = runner.exec(request({ args: ['a'] }));
      workers[0].reply(workers[0].idOf('a'));
      await a;

      vi.advanceTimersByTime(2_000);
      const b = runner.exec(request({ args: ['b'] })); // 猶予の中
      expect(workers).toHaveLength(1);
      vi.advanceTimersByTime(5_000); // 実行中は止めない
      expect(workers[0].terminated).toBe(false);
      workers[0].reply(workers[0].idOf('b'));
      await b;

      vi.advanceTimersByTime(3_000);
      expect(workers[0].terminated).toBe(true);
      const c = runner.exec(request({ args: ['c'] }));
      expect(workers).toHaveLength(2);
      workers[1].reply(workers[1].idOf('c'));
      await c;
    } finally {
      vi.useRealTimers();
    }
  });
});
