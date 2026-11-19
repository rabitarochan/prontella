#!/usr/bin/env node
// /api/repos のポーリング負荷を、隔離サーバー (別ポート・別ホーム) で測る。
//
//   node scripts/bench/repos-bench.mjs --label <名前> [--tree <ソースツリー>] [--port 4734]
//                                      [--rounds 8] [--interval 12000] [--dist] [--out <結果 JSON>]
//
// - 登録済みの実リポジトリー (~/.prontella/config.json の repos) を対象にする。**読むだけ**
//   (git status / git worktree list とファイル監視)。書き込みは隔離領域に作る一時リポジトリーにだけ行う。
// - 隔離領域は OS の一時ディレクトリーに作る。リポジトリーの中 (vt/) に置くと、サーバーが 5 秒ごとに
//   書くメトリクスがその repo の「変化」として監視に届き、毎回再計算になって測定を歪める (実測)。
// - 変更前後を比べるときは --tree で別のソースツリー (main の checkout など) を指して 2 回走らせる。
// - --dist はビルド済み (dist/server) を本番ランチャー bin/prontella.js から起動する。
//
// 見るもの:
//   probe   git を呼ばない軽い GET (/api/repo-groups) を 20ms おきに打った応答時間。
//           サーバーのメインスレッドが止まると、その長さがここに出る
//   polls   12 秒おきの GET /api/repos の所要と、その回の probe の最大値
//   checks  一時リポジトリーへの変更が次の取得に出るか (ファイル監視・API 経由の無効化)
//   server  サーバー自身のメトリクス (git の起動数・イベントループの最大遅延)
//   trace   2 回目以降のポーリングで、どの repo を何をきっかけに計算し直したか
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const label = arg('label');
if (!label || !/^[\w-]+$/.test(label)) {
  console.error('usage: repos-bench.mjs --label <name> [--tree <dir>] [--port 4734] [--rounds 8] [--interval 12000] [--dist] [--out <file>]');
  process.exit(1);
}
const tree = path.resolve(arg('tree', path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')));
const port = Number(arg('port', 4734));
const rounds = Number(arg('rounds', 8));
const interval = Number(arg('interval', 12_000));
const out = arg('out', null);
const iso = path.join(os.tmpdir(), `prontella-repos-bench-${label}-${process.pid}`);
const base = `http://127.0.0.1:${port}`; // localhost は使わない (IPv6 の失敗待ちで 1 リクエスト 2 秒かかる)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

// ---- 隔離ホーム: 実設定から repo の一覧だけ写す
const realHome = os.homedir();
const home = path.join(iso, 'home');
fs.mkdirSync(path.join(home, '.prontella'), { recursive: true });
const real = JSON.parse(fs.readFileSync(path.join(realHome, '.prontella', 'config.json'), 'utf8'));
fs.writeFileSync(
  path.join(home, '.prontella', 'config.json'),
  JSON.stringify({ repos: real.repos, groups: real.groups ?? [], worktreeLayout: real.worktreeLayout }, null, 2),
);

// ---- 変更検知を試す一時リポジトリー (main + linked worktree)
const probe = path.join(iso, 'probe');
const probeLinked = path.join(iso, 'probe=side');
fs.mkdirSync(probe);
git(probe, 'init', '-q', '-b', 'main');
git(probe, 'config', 'user.email', 'bench@example.invalid');
git(probe, 'config', 'user.name', 'bench');
git(probe, 'config', 'core.autocrlf', 'false');
fs.writeFileSync(path.join(probe, 'a.txt'), 'a\n');
git(probe, 'add', '-A');
git(probe, 'commit', '-q', '-m', 'init');
git(probe, 'worktree', 'add', '-q', '-b', 'side', probeLinked);

// ---- サーバー起動 (PTY は作らないので、後始末は taskkill だけで足りる)
const launch = process.argv.includes('--dist')
  ? [path.join(tree, 'bin/prontella.js'), '--port', String(port), '--no-open']
  : [path.join(tree, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'];
const server = spawn(process.execPath, launch, {
  cwd: tree,
  env: {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    PORT: String(port),
    NODE_ENV: 'production',
    PRONTELLA_METRICS: 'dev',
    PRONTELLA_REPOS_TRACE: '1',
    // 隔離ホームでも実際の git 設定 (autocrlf 等) で status を取る。無いと全ファイルが変更に見える
    GIT_CONFIG_GLOBAL: path.join(realHome, '.gitconfig'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

const result = { label, tree, rounds, interval };
try {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/repo-groups`)).ok) break; } catch { /* まだ起動していない */ }
    if (Date.now() > deadline) throw new Error('server did not start\n' + serverLog);
    await sleep(200);
  }
  await sleep(1000);

  // ---- 探針: git を呼ばない軽い GET を打ち続ける
  const probeLatencies = [];
  let probing = true;
  const prober = (async () => {
    while (probing) {
      const t = performance.now();
      try { await (await fetch(`${base}/api/repo-groups`)).arrayBuffer(); } catch { /* 落ちたら本体側で分かる */ }
      probeLatencies.push(performance.now() - t);
      await sleep(20);
    }
  })();

  const getRepos = async () => {
    const t = performance.now();
    const body = await (await fetch(`${base}/api/repos`)).json();
    return { ms: performance.now() - t, body };
  };
  const statusKey = (s) => (s ? [s.ahead, s.behind, s.staged, s.unstaged, s.untracked, s.conflicted].join(',') : 'null');
  const summarize = (list) => list.map((r) => ('worktrees' in r
    ? `${r.name}:${r.gitMode}:${r.worktrees.map((w) => `${w.branch}/${statusKey(w.status)}`).join('|')}${r.error ? ' ERR ' + r.error : ''}`
    : `${r.name}:archived`));

  // ---- A: 定常ポーリング (クライアントと同じ間隔・前回が終わってから次を予約)
  const polls = [];
  let firstBody = null;
  for (let i = 0; i < rounds; i++) {
    const from = probeLatencies.length;
    serverLog += `\n#### poll ${i + 1}\n`;
    const { ms, body } = await getRepos();
    if (i === 0) firstBody = body;
    await sleep(300); // この取得が引き起こした停止が探針に現れるのを待つ
    polls.push({ reposMs: Math.round(ms), probeMaxMs: Math.round(Math.max(0, ...probeLatencies.slice(from))) });
    if (i < rounds - 1) await sleep(Math.max(0, interval - 300));
  }
  serverLog += '\n#### checks\n';
  result.polls = polls;
  result.repoCount = firstBody.length;
  result.worktreeCount = firstBody.reduce((n, r) => n + (r.worktrees?.length ?? 0), 0);
  // 変更前後で応答の中身が同じかを比べるための要約 (--out の JSON にだけ出す)
  result.snapshot = summarize(firstBody);
  // 2 回目以降のポーリングで出た [repos] 行を「poll N: ...」の形で集める (1 回目は全 repo の初回計算)
  result.trace = [];
  let pollNo = 0;
  for (const line of serverLog.split('\n')) {
    const marker = /^#### poll (\d+)$/.exec(line);
    if (marker) pollNo = Number(marker[1]);
    else if (line.startsWith('#### ')) pollNo = 0;
    else if (pollNo >= 2 && line.startsWith('[repos] ')) result.trace.push(`poll ${pollNo}: ${line.slice('[repos] '.length)}`);
  }

  // ---- B: 変更が次の取得に出るか (一時リポジトリーでだけ書き込む)
  const checks = [];
  const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const reg = await (await post('/api/repos', { path: probe })).json();
  const probeStatus = async (wait) => {
    await sleep(wait);
    const { ms, body } = await getRepos();
    const repo = body.find((r) => path.resolve(r.path) === probe);
    const of = (dir) => repo?.worktrees?.find((w) => path.resolve(w.path) === dir)?.status ?? null;
    return { ms: Math.round(ms), main: of(probe), side: of(probeLinked), worktrees: repo?.worktrees?.length ?? 0 };
  };
  const show = (s) => s && `${s.branch} a${s.ahead} s${s.staged} u${s.unstaged} ?${s.untracked}`;
  const check = async (name, wait, act, expect) => {
    await act();
    const s = await probeStatus(wait);
    checks.push({ name, waitMs: wait, ok: expect(s), reposMs: s.ms, main: show(s.main), side: show(s.side), worktrees: s.worktrees });
  };
  await check('registered: clean, 2 worktrees', 300, async () => {}, (s) => s.worktrees === 2 && s.main?.untracked === 0 && s.side?.untracked === 0);
  await check('second read', 1500, async () => {}, (s) => s.main?.untracked === 0);
  await check('new untracked file @main (+150ms)', 150, async () => fs.writeFileSync(path.join(probe, 'new-1.txt'), 'x'), (s) => s.main?.untracked === 1);
  await check('new untracked file @main (+1500ms)', 1500, async () => fs.writeFileSync(path.join(probe, 'new-2.txt'), 'x'), (s) => s.main?.untracked === 2);
  await check('edit tracked @main (+150ms)', 150, async () => fs.writeFileSync(path.join(probe, 'a.txt'), 'changed\n'), (s) => s.main?.unstaged === 1);
  await check('git add (CLI) @main (+150ms)', 150, async () => git(probe, 'add', '-A'), (s) => s.main?.staged === 3 && s.main?.untracked === 0);
  await check('git commit (CLI) @main (+150ms)', 150, async () => git(probe, 'commit', '-q', '-m', 'c2'), (s) => s.main?.staged === 0);
  await check('new file @linked worktree (+150ms)', 150, async () => fs.writeFileSync(path.join(probeLinked, 'l.txt'), 'x'), (s) => s.side?.untracked === 1);
  await check('git add (CLI) @linked (+150ms)', 150, async () => git(probeLinked, 'add', '-A'), (s) => s.side?.staged === 1 && s.side?.untracked === 0);
  await check('git checkout -b (CLI) @main (+150ms)', 150, async () => git(probe, 'checkout', '-q', '-b', 'topic'), (s) => s.main?.branch === 'topic');
  await check('POST /api/git/stage-all after edit (+0ms)', 0, async () => {
    fs.writeFileSync(path.join(probe, 'api.txt'), 'x');
    await post('/api/git/stage-all', { dir: probe });
  }, (s) => s.main?.staged === 1);
  await check('git worktree add (CLI) (+150ms)', 150, async () => git(probe, 'worktree', 'add', '-q', '-b', 'third', path.join(iso, 'probe=third')), (s) => s.worktrees === 3);
  await check('git worktree remove (CLI) (+300ms)', 300, async () => git(probe, 'worktree', 'remove', '--force', path.join(iso, 'probe=third')), (s) => s.worktrees === 2);
  await check('git worktree remove the watched one (CLI) (+300ms)', 300, async () => git(probe, 'worktree', 'remove', '--force', probeLinked), (s) => s.worktrees === 1);
  await fetch(`${base}/api/repos/${encodeURIComponent(reg.id)}`, { method: 'DELETE' });
  result.checks = checks;

  probing = false;
  await prober;
  const lat = [...probeLatencies].sort((a, b) => a - b);
  result.probe = {
    samples: lat.length,
    p50: +lat[Math.floor(lat.length * 0.5)].toFixed(1),
    p99: +lat[Math.floor(lat.length * 0.99)].toFixed(1),
    max: Math.round(lat[lat.length - 1]),
    over100ms: lat.filter((v) => v > 100).length,
    over500ms: lat.filter((v) => v > 500).length,
    blockedMsOver100: Math.round(lat.filter((v) => v > 100).reduce((a, b) => a + b, 0)),
  };

  // ---- サーバー自身のメトリクス (dev は 5 秒ごとに書く)
  await sleep(6500);
  const mdir = path.join(home, '.prontella', 'metrics', 'dev');
  const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
  const records = fs.existsSync(mdir)
    ? fs.readdirSync(mdir).flatMap((f) => fs.readFileSync(path.join(mdir, f), 'utf8').split('\n').filter(Boolean).map(parse).filter(Boolean))
    : [];
  const snaps = records.filter((r) => r.k === 'snapshot' && (r.src ?? 'server') === 'server');
  const gitBySub = {};
  const waits = {};
  for (const s of snaps) {
    for (const h of s.hist ?? []) {
      if (h.n === 'git') gitBySub[h.l?.git ?? '?'] = (gitBySub[h.l?.git ?? '?'] ?? 0) + h.h.c;
      if (h.n === 'git.wait' || h.n === 'git.wait.bg') {
        const w = (waits[h.n] ??= { count: 0, maxMs: 0 });
        w.count += h.h.c;
        w.maxMs = Math.max(w.maxMs, Math.round(h.h.max));
      }
    }
  }
  const last = snaps[snaps.length - 1];
  const counter = (n) => last?.counters?.find((c) => c.n === n)?.v ?? null;
  result.server = {
    gitSpans: gitBySub,
    gitSpansTotal: Object.values(gitBySub).reduce((a, b) => a + b, 0),
    gitWait: waits,
    reposPollGitCalls: counter('repos.poll.gitCalls'),
    watchEvents: counter('repos.watch.events'),
    watchFired: counter('repos.watch.fired'),
    watchMissed: counter('repos.watch.missed'),
    loopMaxMs: Math.round(Math.max(0, ...snaps.map((s) => s.proc?.loop?.max ?? 0))),
    snapshotsWithP99Over100: `${snaps.filter((s) => (s.proc?.loop?.p99 ?? 0) > 100).length}/${snaps.length}`,
    hangEvents: records.filter((r) => r.k === 'hang').length,
  };
} catch (e) {
  result.error = String(e?.stack ?? e);
} finally {
  try { execFileSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { server.kill(); }
  await sleep(1500);
  try { fs.rmSync(iso, { recursive: true, force: true }); } catch (e) { result.cleanupError = String(e); }
  result.cleanup = fs.existsSync(iso) ? 'LEFTOVER ' + iso : 'ok';
}

if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
if (result.error) {
  console.log(`${label}: ERROR ${result.error}`);
  console.log('--- server log\n' + serverLog.slice(-3000));
  process.exitCode = 1;
} else {
  const failed = result.checks.filter((c) => !c.ok).map((c) => c.name);
  console.log(`== ${label}  (${result.repoCount} repos / ${result.worktreeCount} worktrees, cleanup=${result.cleanup})`);
  console.log(`  GET /api/repos ms per poll : ${result.polls.map((p) => p.reposMs).join(', ')}`);
  console.log(`  probe max ms per poll      : ${result.polls.map((p) => p.probeMaxMs).join(', ')}`);
  console.log(`  probe overall              : ${JSON.stringify(result.probe)}`);
  console.log(`  server                     : ${JSON.stringify(result.server)}`);
  console.log(`  change checks              : ${result.checks.length - failed.length}/${result.checks.length} ok${failed.length ? '  FAILED: ' + failed.join(' ; ') : ''}`);
  console.log(`  GET ms during checks       : ${result.checks.map((c) => c.reposMs).join(', ')}`);
  console.log(`  recomputed after poll 1    :${result.trace.length ? '\n    ' + result.trace.join('\n    ') : ' (nothing)'}`);
}
