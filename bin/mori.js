#!/usr/bin/env node
// Launcher for `npx mori-ade` (command: `mori`) — starts the server and opens a browser.
// `mori ls` などのサブコマンドは、動いている Mori を操作する CLI (bin/cli.js) へ振り分ける。
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COMMANDS, USAGE, runCli } from './cli.js';

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`mori — Git worktree × Claude Code agent deck

使い方:
  mori [オプション]

オプション:
  --port <n>   待ち受けポート (既定: ~/.mori/config.json の "port"、無ければ 3711)
  --no-open    起動時にブラウザを開かない
  -h, --help   このヘルプを表示

サーバーは 127.0.0.1 のみで待ち受けます。ブラウザを閉じても
ターミナルセッションはサーバーが生きている限り維持されます。

${USAGE}`);
  process.exit(0);
}

if (COMMANDS.includes(args[0])) {
  let code;
  try {
    code = await runCli(args);
  } catch (err) {
    console.error(`[mori] ${err instanceof Error ? err.message : String(err)}`);
    code = 1;
  }
  // Windows のコンソールへの書き込みは非同期なので、出し切ってから終わる (process.exit は書きかけを捨てる)
  await new Promise((resolve) => process.stdout.write('', resolve));
  await new Promise((resolve) => process.stderr.write('', resolve));
  process.exit(code);
}

function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(__dirname, '../dist/server/index.js');
if (!existsSync(serverEntry)) {
  console.error('ビルド済みサーバーが見つかりません。リポジトリーから実行している場合は `npm run build` を先に実行してください。');
  process.exit(1);
}

// 下で process.env を書き換える前に、継承した環境をスナップショットしておく。
// deck が自分のために書く PORT / NODE_ENV を子プロセス (git や ripgrep) へ
// 引き継がせないため。ターミナルと Agent SDK にはさらに別系統の env を渡す
// (server/childEnv.ts を参照)。
const { captureInheritedEnv } = await import(
  pathToFileURL(path.join(__dirname, '../dist/server/childEnv.js')).href
);
captureInheritedEnv();

const dist = (file) => pathToFileURL(path.join(__dirname, '../dist/server', file)).href;
const { resolvePort } = await import(dist('port.js'));
const { loadConfig } = await import(dist('config.js'));
let configPort;
try {
  configPort = loadConfig().port;
} catch {
  // 壊れた config.json の扱い (退避と通知) はサーバー側に任せる。ポートは既定へ
}
const resolved = resolvePort(argValue('--port'), process.env.PORT, configPort);
if ('error' in resolved) {
  console.error(`[mori] ${resolved.error}`);
  process.exit(1);
}
const port = resolved.port;
process.env.PORT = String(port);
process.env.NODE_ENV ??= 'production';

// 起動の確認はポートへの疎通ではなく、このプロセスのサーバーの listening を待つ。疎通で判定すると、
// 同じポートで別の mori が動いているときにそちらを開いてしまう。待ち受けに失敗したら
// サーバー側が理由を出して終了する (server/index.ts)
const { listening } = await import(pathToFileURL(serverEntry).href);
await listening;

const url = `http://localhost:${port}`;

function openBrowser(target) {
  const [cmd, cmdArgs] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', target]]
      : process.platform === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
  try {
    spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // opening is best-effort; the URL is printed below
  }
}

// Electron のデスクトップ版 (utilityProcess) から起動されたときは、親に待ち受けの完了を知らせる
process.parentPort?.postMessage({ type: 'ready', port });
if (!args.includes('--no-open')) openBrowser(url);
console.log(`[mori] ${url} で起動しました (Ctrl+C で終了)`);
