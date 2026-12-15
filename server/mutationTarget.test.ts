import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalCommonDir, mutationCommonDir } from './mutationTarget.js';

// 実 git でリポジトリーを 2 つ作る (並列実行中は 1 回の起動が 1 秒近くかかることがある)
describe('mutationCommonDir', { timeout: 30_000 }, () => {
  let base: string;
  let main: string;
  let linked: string;
  let other: string;
  let plain: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-target-'));
    main = path.join(base, 'main');
    linked = path.join(base, 'linked');
    other = path.join(base, 'other');
    plain = path.join(base, 'plain');
    for (const dir of [main, other, plain]) fs.mkdirSync(dir);
    for (const dir of [main, other]) {
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 'test@example.invalid');
      git(dir, 'config', 'user.name', 'test');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'init');
    }
    git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
    fs.mkdirSync(path.join(linked, 'sub'));
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  const mainCommon = () => fs.realpathSync.native(path.join(main, '.git'));

  it('main・linked worktree・その下位ディレクトリーは、どれも main の .git に解決する', () => {
    expect(mutationCommonDir({ dir: main })).toBe(mainCommon());
    expect(mutationCommonDir({ dir: linked })).toBe(mainCommon());
    expect(mutationCommonDir({ root: path.join(linked, 'sub'), path: 'x.txt' })).toBe(mainCommon());
    expect(mutationCommonDir({ cwd: main })).toBe(mainCommon());
    expect(canonicalCommonDir(linked)).toBe(mainCommon());
  });

  it('別のリポジトリーとは一致しない', () => {
    expect(mutationCommonDir({ dir: other })).toBe(fs.realpathSync.native(path.join(other, '.git')));
    expect(mutationCommonDir({ dir: other })).not.toBe(mainCommon());
  });

  it.skipIf(process.platform !== 'win32')('大文字小文字が違っても同じ文字列になる', () => {
    expect(mutationCommonDir({ dir: linked.toUpperCase() })).toBe(mainCommon());
  });

  it('場所を確定できなければ null (= 全 repo を無効化)', () => {
    expect(mutationCommonDir(undefined)).toBeNull();
    expect(mutationCommonDir({})).toBeNull(); // 場所のフィールドが無い (例: /api/terminals/:id/kill)
    expect(mutationCommonDir({ path: main })).toBeNull(); // path は場所のフィールドではない
    expect(mutationCommonDir({ dir: plain })).toBeNull(); // git リポジトリーではない (git init の直前など)
    expect(mutationCommonDir({ dir: [main] })).toBeNull(); // 配列 body
    expect(mutationCommonDir({ dir: '' })).toBeNull();
    expect(mutationCommonDir({ dir: 'main' })).toBeNull(); // 相対パス
    expect(mutationCommonDir({ dir: main, root: other })).toBeNull(); // 2 つの別リポジトリー
  });

  it('同じリポジトリーを指すフィールドが 2 つあれば絞れる', () => {
    expect(mutationCommonDir({ dir: main, cwd: linked })).toBe(mainCommon());
  });

  it.skipIf(process.platform !== 'win32')('UNC には fs で触らず null', () => {
    const spy = { calls: 0 };
    const original = fs.existsSync;
    fs.existsSync = ((p: fs.PathLike) => {
      spy.calls++;
      return original(p);
    }) as typeof fs.existsSync;
    try {
      expect(mutationCommonDir({ dir: '\\\\attacker.invalid\\share\\repo' })).toBeNull();
      expect(mutationCommonDir({ root: '//attacker.invalid/share/repo' })).toBeNull();
      expect(mutationCommonDir({ cwd: '\\\\?\\UNC\\attacker.invalid\\share' })).toBeNull();
      expect(spy.calls).toBe(0);
      // 陰性対照: このスパイがローカルパスでの呼び出しを数えられること (数えられないなら上の 0 は無意味)
      mutationCommonDir({ dir: main });
      expect(spy.calls).toBeGreaterThan(0);
    } finally {
      fs.existsSync = original;
    }
  });
});
