import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepoWatch, type WatchFn } from './repoWatch.js';

/** fs.watch の代わり。張られた監視を覚えておき、テストがイベントを手で流す。 */
function harness(over: { supported?: boolean; identity?: (dir: string) => bigint | null; directories?: string[] } = {}) {
  const changes: string[] = [];
  const open = new Map<string, { emit: (type: string, file: string | null) => void; fail: () => void }>();
  const closed: string[] = [];
  const directories = new Set((over.directories ?? []).map((d) => path.resolve(d)));
  const watch: WatchFn = (dir, onEvent, onError) => {
    open.set(dir, { emit: onEvent, fail: onError });
    return {
      close: () => {
        closed.push(dir);
        open.delete(dir);
      },
    };
  };
  const repoWatch = createRepoWatch({
    onChange: (key) => changes.push(key),
    supported: over.supported ?? true,
    watch,
    identity: over.identity ?? (() => 1n),
    isDirectory: (abs) => directories.has(path.resolve(abs)),
  });
  return { repoWatch, changes, open, closed };
}

const A = path.resolve('/repos/a');
const A_LINKED = path.resolve('/repos/a=feature');

describe('repoWatch: 何を変化とみなすか', () => {
  it('作成・削除・改名 (rename) は変化', () => {
    const { repoWatch, changes, open } = harness();
    repoWatch.sync('a', [A], true);
    open.get(A)!.emit('rename', 'new.txt');
    expect(changes).toEqual(['a']);
  });

  it('ファイルへの change は変化', () => {
    const { repoWatch, changes, open } = harness();
    repoWatch.sync('a', [A], true);
    open.get(A)!.emit('change', path.join('src', 'main.ts'));
    expect(changes).toEqual(['a']);
  });

  it('現存するディレクトリーへの change は無視する (git status が読むだけで届く)', () => {
    const { repoWatch, changes, open } = harness({
      directories: [path.join(A, '.git'), path.join(A, '.git', 'refs', 'heads')],
    });
    repoWatch.sync('a', [A], true);
    open.get(A)!.emit('change', '.git');
    open.get(A)!.emit('change', path.join('.git', 'refs', 'heads'));
    expect(changes).toEqual([]);
    // 無視した後でも、本物の変化は届く
    open.get(A)!.emit('rename', path.join('.git', 'index.lock'));
    expect(changes).toEqual(['a']);
  });

  it('ファイル名の無いイベントは変化とみなす (何が変わったか分からない)', () => {
    const { repoWatch, changes, open } = harness();
    repoWatch.sync('a', [A], true);
    open.get(A)!.emit('change', null);
    expect(changes).toEqual(['a']);
  });
});

describe('repoWatch: 知らせるのは arm ごとに 1 回', () => {
  it('一度知らせたら、次の arm まで黙る', () => {
    const { repoWatch, changes, open } = harness();
    repoWatch.sync('a', [A], true);
    for (let i = 0; i < 1000; i++) open.get(A)!.emit('rename', `f${i}`);
    expect(changes).toEqual(['a']);

    repoWatch.arm('a');
    open.get(A)!.emit('rename', 'again');
    expect(changes).toEqual(['a', 'a']);
  });

  it('黙っている間は「ディレクトリーか」の判定もしない (ビルド中の大量イベントで stat しない)', () => {
    let statCalls = 0;
    const open = new Map<string, (type: string, file: string | null) => void>();
    const repoWatch = createRepoWatch({
      onChange: () => {},
      supported: true,
      watch: (dir, onEvent) => {
        open.set(dir, onEvent);
        return { close: () => {} };
      },
      identity: () => 1n,
      isDirectory: () => {
        statCalls += 1;
        return false;
      },
    });
    repoWatch.sync('a', [A], true);
    for (let i = 0; i < 500; i++) open.get(A)!('change', `f${i}`);
    expect(statCalls).toBe(1);
  });

  it('repo ごとに独立している', () => {
    const { repoWatch, changes, open } = harness();
    const B = path.resolve('/repos/b');
    repoWatch.sync('a', [A], true);
    repoWatch.sync('b', [B], true);
    open.get(A)!.emit('rename', 'x');
    open.get(B)!.emit('rename', 'y');
    open.get(A)!.emit('rename', 'z');
    expect(changes).toEqual(['a', 'b']);
  });
});

describe('repoWatch: 監視対象の同期', () => {
  it('対応していない環境では何も張らず false を返す', () => {
    const { repoWatch, open } = harness({ supported: false });
    expect(repoWatch.sync('a', [A], true)).toBe(false);
    expect(open.size).toBe(0);
  });

  it('全部張れたら true。他の対象の配下にあるディレクトリーには張らない', () => {
    const { repoWatch, open } = harness();
    const nested = path.join(A, '.worktrees', 'x');
    expect(repoWatch.sync('a', [A, nested, A_LINKED, path.join(A, '.git')], true)).toBe(true);
    expect([...open.keys()].sort()).toEqual([A, A_LINKED].sort());
    expect(repoWatch.stats()).toEqual({ watchedRepos: 1, watchedRoots: 2 });
  });

  it('prune=false は足すだけ、prune=true は要らなくなった監視を閉じる', () => {
    const { repoWatch, open, closed } = harness();
    repoWatch.sync('a', [A, A_LINKED], true);
    repoWatch.sync('a', [A], false);
    expect(open.has(A_LINKED)).toBe(true);
    repoWatch.sync('a', [A], true);
    expect(open.has(A_LINKED)).toBe(false);
    expect(closed).toEqual([A_LINKED]);
  });

  it('同じ対象で呼び直しても張り替えない', () => {
    const { repoWatch, closed } = harness();
    repoWatch.sync('a', [A], true);
    repoWatch.sync('a', [A], true);
    expect(closed).toEqual([]);
  });

  it('存在しないディレクトリーは張れず false', () => {
    const { repoWatch, open } = harness({ identity: (dir) => (dir === A ? 1n : null) });
    expect(repoWatch.sync('a', [A, A_LINKED], true)).toBe(false);
    expect([...open.keys()]).toEqual([A]);
  });

  it('同じパスに別のディレクトリーが作り直されていたら張り替える', () => {
    let id = 1n;
    const { repoWatch, open, closed } = harness({ identity: () => id });
    repoWatch.sync('a', [A], true);
    const before = open.get(A);
    id = 2n;
    expect(repoWatch.sync('a', [A], true)).toBe(true);
    expect(closed).toEqual([A]);
    expect(open.get(A)).not.toBe(before);
  });

  it('張るのに失敗したら false (例外にしない)', () => {
    const repoWatch = createRepoWatch({
      onChange: () => {},
      supported: true,
      watch: () => {
        throw new Error('EPERM');
      },
      identity: () => 1n,
    });
    expect(repoWatch.sync('a', [A], true)).toBe(false);
  });
});

describe('repoWatch: 監視しているディレクトリー自身が消えたとき', () => {
  it('絶対パスのイベントが届いたら監視を閉じて変化を知らせる (閉じないとイベントが止まらない)', () => {
    const { repoWatch, changes, open, closed } = harness();
    repoWatch.sync('a', [A, A_LINKED], true);
    const emit = open.get(A_LINKED)!.emit;
    emit('rename', path.resolve(A_LINKED));
    expect(closed).toEqual([A_LINKED]);
    expect(changes).toEqual(['a']);
    // 閉じた後に残りのイベントが届いても何もしない
    emit('rename', path.resolve(A_LINKED));
    expect(changes).toEqual(['a']);
    // 次の sync が、まだ在れば張り直す
    expect(repoWatch.sync('a', [A, A_LINKED], true)).toBe(true);
    expect(open.has(A_LINKED)).toBe(true);
  });

  it('監視のエラーでも閉じて知らせる', () => {
    const { repoWatch, changes, open, closed } = harness();
    repoWatch.sync('a', [A], true);
    open.get(A)!.fail();
    expect(closed).toEqual([A]);
    expect(changes).toEqual(['a']);
  });

  it('releaseUnder: 指定したディレクトリー以下を根にする監視だけ閉じる', () => {
    const { repoWatch, changes, open } = harness();
    const B = path.resolve('/repos/b');
    repoWatch.sync('a', [A, A_LINKED], true);
    repoWatch.sync('b', [B], true);
    repoWatch.releaseUnder(A_LINKED);
    expect([...open.keys()].sort()).toEqual([A, B].sort());
    expect(changes).toEqual(['a']);
  });

  it('drop: その repo の監視を全部閉じる', () => {
    const { repoWatch, open } = harness();
    repoWatch.sync('a', [A, A_LINKED], true);
    repoWatch.drop('a');
    expect(open.size).toBe(0);
    expect(repoWatch.stats()).toEqual({ watchedRepos: 0, watchedRoots: 0 });
  });
});

// 判別ルールの回帰テスト。モックではなく OS の監視と実 git に当てる — ルールの根拠は
// 「git status がどんなイベントを起こすか」という実測で、そこが変われば壊れるのはここ。
describe.runIf(process.platform === 'win32')('repoWatch: 実際のファイル監視と git (Windows)', () => {
  let base: string;
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const STATUS = ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'];

  it('読み取りでは発火せず、変更では発火する (linked worktree を含む)', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'prontella-repowatch-'));
    const main = path.join(base, 'main');
    const linked = path.join(base, 'linked');
    fs.mkdirSync(path.join(main, 'src'), { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', 'test@example.invalid');
    git(main, 'config', 'user.name', 'test');
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(main, 'src', `f${i}.txt`), `line ${i}\n`);
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
    await sleep(300);

    let fired = 0;
    const repoWatch = createRepoWatch({ onChange: () => { fired += 1; } });
    try {
      expect(repoWatch.sync('r', [main, linked], true)).toBe(true);
      await sleep(200);

      /** fn を実行し、その間に onChange が呼ばれたかを返す。 */
      const firesDuring = async (fn: () => void): Promise<boolean> => {
        repoWatch.arm('r');
        const before = fired;
        fn();
        await sleep(300);
        return fired > before;
      };

      // 陰性: /api/repos が実際に起動するコマンド
      for (let i = 0; i < 3; i++) {
        expect(await firesDuring(() => git(main, ...STATUS)), 'status @main').toBe(false);
        expect(await firesDuring(() => git(linked, ...STATUS)), 'status @linked').toBe(false);
        expect(await firesDuring(() => git(main, 'worktree', 'list', '--porcelain')), 'worktree list').toBe(false);
      }

      // 陽性
      expect(await firesDuring(() => fs.writeFileSync(path.join(main, 'src', 'f1.txt'), 'changed\n')), 'edit @main').toBe(true);
      expect(await firesDuring(() => git(main, 'add', '-A')), 'add @main').toBe(true);
      expect(await firesDuring(() => git(main, 'commit', '-q', '-m', 'c2')), 'commit @main').toBe(true);
      expect(await firesDuring(() => git(main, 'branch', 'topic')), 'branch').toBe(true);
      expect(await firesDuring(() => fs.writeFileSync(path.join(linked, 'src', 'f2.txt'), 'changed\n')), 'edit @linked').toBe(true);
      // linked worktree の index は main の .git/worktrees/ にある
      expect(await firesDuring(() => git(linked, 'add', '-A')), 'add @linked').toBe(true);

      // 監視中の worktree を git が消せる。消えた後は監視が閉じる (イベントを吐き続けない)
      repoWatch.arm('r');
      git(main, 'worktree', 'remove', '--force', linked);
      await sleep(500);
      expect(fs.existsSync(linked)).toBe(false);
      expect(repoWatch.stats().watchedRoots).toBe(1);
    } finally {
      repoWatch.drop('r');
      await sleep(100);
    }
  }, 30_000);
});
