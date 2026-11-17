// e2e 用のサーバー。使い捨てのホームと git リポジトリーを作り直してから、prontella の
// サーバーを単体で起動する (ビルド済みの client/dist を配信する)。
//
// ホームを差し替えるのは、設定 (~/.prontella) を実データから切り離すため。ポートも別にする。
// 手順と罠は .claude/skills/pj-isolated-verify/SKILL.md。
// 起動と停止は Playwright (playwright.config.ts の webServer) が受け持つ。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 測る対象 (server/ と client/dist を持つツリー)。既定はこのリポジトリー自身。
// E2E_APP_ROOT で別の作業コピー (git worktree) を指すと、そちらのビルドを同じテストで測れる
const appRoot = process.env.E2E_APP_ROOT ? path.resolve(root, process.env.E2E_APP_ROOT) : root;
const base = path.join(root, 'vt', 'e2e');
const home = path.join(base, 'home');
const port = process.env.E2E_PORT ?? '4799';
// e2e/env.ts の REPOS と揃える
const repos = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india'];

// 前回の残りを消す。消せないなら、前回のサーバーかシェルがまだ掴んでいる — 黙って続けると
// 古い状態の上でテストが走るので、ここで止める
fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
fs.mkdirSync(home, { recursive: true });

for (const name of repos) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'ignore' });
  // ホームを差し替えると ~/.gitconfig が見えなくなる。改行の変換と作者はリポジトリーに書く
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'e2e');
  git('config', 'user.email', 'e2e@example.invalid');
  fs.writeFileSync(path.join(dir, 'a.txt'), `${name}\n`);
  // テストがシェルに書かせるファイル (o-*.txt) を、Git のパネルに出さない
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'o-*.txt\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
}

const env = { ...process.env, USERPROFILE: home, HOME: home, PORT: port, NODE_ENV: 'production' };
if (process.platform === 'win32') {
  env.HOMEDRIVE = home.slice(0, 2);
  env.HOMEPATH = home.slice(2);
}
// node は実体 (process.execPath) で起動する: ホームを差し替えると、バージョン管理ツールの
// シムは自分の置き場を見失う
const child = spawn(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'server/index.ts'], {
  cwd: appRoot,
  env,
  stdio: 'inherit',
});
child.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill());
