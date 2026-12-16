// e2e 用のサーバー。使い捨てのホームと git リポジトリーを作り直してから、mori の
// サーバーを単体で起動する (ビルド済みの client/dist を配信する)。
//
// ホームを差し替えるのは、設定 (~/.mori) を実データから切り離すため。ポートも別にする。
// 手順と罠は .claude/skills/pj-isolated-verify/SKILL.md。
// 起動と停止は Playwright (playwright.config.ts の webServer) が受け持つ。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeConversation } from './fixtures.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 測る対象 (server/ と client/dist を持つツリー)。既定はこのリポジトリー自身。
// E2E_APP_ROOT で別の作業コピー (git worktree) を指すと、そちらのビルドを同じテストで測れる
const appRoot = process.env.E2E_APP_ROOT ? path.resolve(root, process.env.E2E_APP_ROOT) : root;
const base = path.join(root, 'vt', 'e2e');
const home = path.join(base, 'home');
const port = process.env.E2E_PORT ?? '4799';
// e2e/env.ts の REPOS と揃える
const repos = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike'];
// e2e/env.ts の HISTORY と揃える: 「以前のセッション」のテストが使う、会話の記録 2 本
const history = {
  repo: 'juliet',
  older: { id: '11111111-1111-4111-8111-111111111111', prompt: 'e2e first conversation', reply: 'first reply' },
  newer: { id: '22222222-2222-4222-8222-222222222222', prompt: 'e2e second conversation', reply: 'second reply' },
};
// e2e/env.ts の RESTORE と揃える
const restore = {
  repo: 'mike',
  conversation: { id: '33333333-3333-4333-8333-333333333333', prompt: 'e2e restored conversation', reply: 'restored reply' },
};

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

// Claude Code が残す形の会話の記録を、使い捨てのホームに置く (更新時刻の新しい順に一覧へ並ぶ)
const historyDir = path.join(base, history.repo);
writeConversation(home, historyDir, { ...history.older, at: new Date(Date.now() - 3_600_000) });
writeConversation(home, historyDir, { ...history.newer, at: new Date() });
writeConversation(home, path.join(base, restore.repo), { ...restore.conversation, at: new Date() });

const env = { ...process.env, USERPROFILE: home, HOME: home, PORT: port, NODE_ENV: 'production' };
// 会話の記録の置き場を指す変数が残っていると、差し替えたホームではなく実物を読む
delete env.CLAUDE_CONFIG_DIR;
if (process.platform === 'win32') {
  env.HOMEDRIVE = home.slice(0, 2);
  env.HOMEPATH = home.slice(2);
}
// node は実体 (process.execPath) で起動する: ホームを差し替えると、バージョン管理ツールの
// シムは自分の置き場を見失う。tsx は CLI ではなく --import で読み込む: CLI だとサーバーが孫プロセスに
// なり、テストが書かれた pid を終わらせてもサーバーが残る
const tsx = pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const restartFile = path.join(base, 'restart');
let child;
function start() {
  child = spawn(process.execPath, ['--import', tsx, 'server/index.ts'], { cwd: appRoot, env, stdio: 'inherit' });
  fs.writeFileSync(path.join(base, 'server.pid'), String(child.pid));
  child.on('exit', (code) => {
    // 頼まれたときだけ起動し直す (Playwright が全体を止めるときに、新しいサーバーを残さない)
    if (!fs.existsSync(restartFile)) process.exit(code ?? 1);
    fs.rmSync(restartFile);
    start();
  });
}
start();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill());
