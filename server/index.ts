import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { childEnv, terminalEnv, warmTerminalEnv } from './childEnv.js';
import * as config from './config.js';
import * as git from './git.js';
import * as files from './files.js';
import * as diffEncoding from './diffEncoding.js';
import * as search from './search.js';
import { buildPartialPatchLines, checkApplyHunksRequest, hashHunk, splitDiffHunks, type ApplyDirection } from './diffPatch.js';
import { PtyManager, aggregateStatus, conptyMode, homeDir, normalizePath, type SessionInfo } from './pty.js';
import { ensureHookAssets, warnIfHooksBlocked } from './hooks.js';
import { AgentSessionManager, validAnswers } from './agentSession.js';
import { attachEvents, broadcastEvent, eventsSocketCount } from './sessionEvents.js';
import { TimelineStore, timelineDbPath } from './timeline/store.js';
import { pickTarget } from './timeline/instruct.js';
import { PtyCapture, type TimelineDeps } from './timeline/capture.js';
import { PtyChat } from './ptyChat.js';
import { createSnapshotCache, type SnapshotCache } from './reposSnapshot.js';
import { createRepoWatch } from './repoWatch.js';
import { canonicalCommonDir, mutationCommonDir } from './mutationTarget.js';
import { loadRecords, restoreTerminals } from './terminalRestore.js';
import { checkResumeRequest, findHistoryEntry, listHistory, loadHistoryEvents, type HistoryEntry } from './sessionHistory.js';
import { getUsage } from './usage.js';
import { initMetrics, metrics, metricsInfo, packageVersion, setMetricsTier, writeHeapSnapshot, writeRecord } from './metrics/index.js';
import { ingestClientRecords } from './metrics/ingest.js';
import { buildAnonBundle, bundleFileName } from './metrics/bundle.js';
import { httpMetricsMiddleware } from './metrics/http.js';
import { isUserSettableTier } from './metrics/config.js';
import { instrumentSocket } from './metrics/ws.js';
import { HOOK_EVENTS } from './hooks.js';
import { attachVncBridge, getVncTarget, probeVncTarget } from './vnc.js';
import { launchEditor, resolveEditor } from './editorLaunch.js';
import { keepAlive } from './wsKeepAlive.js';
import { parseAllowedHosts, rejectReason } from './originGuard.js';
import { LspHost } from './lsp/host.js';
import { attachLsp } from './lsp/session.js';
import { DEFAULT_CONFIG as LSP_DEFAULT_CONFIG, MODES_BY_SERVER, checkLspConfig, fsListDir, isServerId, launchEnv, type LspConfig } from './lsp/registry.js';
import { attachDebug, readLaunchJson } from './debug/session.js';
import { DEFAULT_CONFIG as DEBUG_DEFAULT_CONFIG, checkDebugConfig, isAdapterId, type DebugConfig } from './debug/registry.js';
import { defaultAvailable, parseLaunchConfigs } from './debug/launchConfig.js';

const PORT = Number(process.env.PORT) || 3711;
// 既定はループバックのみ。deck は認証を持たないため、LAN へ公開するときは
// MORI_HOST=0.0.0.0 等を明示的に指定する (起動時に警告を出す)。
const HOST = process.env.MORI_HOST || '127.0.0.1';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 別のサイトからの接続を断る (originGuard.ts)。名前で開くホストは config.json の "allowedHosts" に書く。
// 起動時に 1 回だけ読む ("port" と同じく、変えたら再起動)
const ALLOWED_HOSTS = (() => {
  try {
    return parseAllowedHosts(config.loadConfig().allowedHosts);
  } catch {
    return [];
  }
})();
const warnedRejects = new Set<string>();

function allowedRequest(req: http.IncomingMessage): boolean {
  const reason = rejectReason(req.headers.host, req.headers.origin, ALLOWED_HOSTS);
  if (reason === null) return true;
  if (!warnedRejects.has(reason) && warnedRejects.size < 50) {
    warnedRejects.add(reason);
    console.warn(`[mori] 別のサイトからの接続を断りました (${reason})。自分で使う名前なら ~/.mori/config.json の "allowedHosts" に足して再起動してください。`);
  }
  return false;
}

// 単発の未捕捉例外でサーバープロセス全体が落ちるのを防ぐ。ローカル開発ツールとして、
// ログだけ出してプロセスは生かし続け、個別リクエストが 500 を返すだけに留める。
process.on('uncaughtException', (err) => {
  console.error('[mori] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[mori] unhandledRejection:', reason);
});

const app = express();
// HTTP 計測は body-parser より前 (後ろだと 413 等の body-parser エラーを観測できない)。
// tier が off のときは next() を呼ぶだけ。
app.use(httpMetricsMiddleware(metrics));
app.use((req, res, next) => {
  if (allowedRequest(req)) return next();
  res.status(403).json({ error: '別のサイトからの接続は受け付けません' });
});
app.use(express.json({ limit: '10mb' }));
// ---- /api/repos の repo 単位キャッシュ ---------------------------------------
//
// GET /api/repos が返すうち git を叩いて作る部分 (worktree 一覧と各 worktree の status) は
// repo ごとにキャッシュし、**変わったかもしれない repo だけ**計算し直す。
//
// なぜ必要か: 全 repo を毎回計算すると git を約 40 プロセス起動する (17 repo / 22 worktree)。
// 実運用の計測 (2026-11-18、26 時間) では応答の 93.4% が前回と同一だった。
//
// キャッシュを捨てる契機は 3 つ:
//   (1) GET/HEAD/OPTIONS 以外のリクエスト — 下のミドルウェアが、リクエストが触る repo
//       (body の dir / root / cwd と同じ .git を共有する repo) を無効化する。場所が分からなければ全 repo
//   (2) ファイル監視 — 作業ツリーか .git の中が変わった repo だけ無効化する (repoWatch.ts)
//   (3) 時間切れ — 監視できている repo は REPOS_WATCHED_TTL_MS (監視の取りこぼしに備えた保険)、
//       監視できていない repo は REPOS_TTL_MS (= ポーリングのたびに計算する従来動作)
//
// 同じ repo への同時計算は 1 本に畳む (reposSnapshot.ts)。畳んだときの唯一の危険は
// 「コミット直後の refresh に、コミット**前**に始まった計算の結果を渡してしまう」こと。
// それを防ぐのが reposSnapshot の epoch (世代カウンター) で、(1) も (2) も epoch を進める。
//
// (1) でルートを選別しないのは意図的。書き込み系ルートは現時点で 56 本あり (/api/git/* だけで
// 38 本)、そこから「git 状態を変えるもの」を人手で選ぶ設計は、1 本の入れ忘れが
// そのまま「コミットしたのに UI が古いまま」という再現しづらいバグになる。
// 偽陽性 (/api/fs/reveal, /api/editor/open, POST /api/terminals など git 状態を
// 変えないもの) のコストは「次の 1 回だけ、その repo (場所が分からなければ全 repo) を再計算」で、
// いずれも低頻度のユーザー操作 (実運用 28 時間で、下の除外 3 本を除く非 GET は合計 45 回)。
// 絞り込みも、ルートではなく body の場所で決める — ルートを人手で選ぶのと違い、入れ忘れが起きない。
const REPOS_TTL_MS = 1000;
// repo ごとに 10〜15 分へずらす。全 repo が同時に切れると git をまとめて起動する山ができる。
// 当初の 45〜75 秒では、監視の見逃し (repos.watch.missed) が 11 日間 0 のまま、この計算で
// git を 22.7 万本起動し、その約 9 割が時間切れによる再計算だった (2026-12-14、25 repo / 35 worktree)。
const REPOS_WATCHED_TTL_MS = 10 * 60_000;
const REPOS_WATCHED_TTL_SPREAD_MS = 5 * 60_000;

/** repo の応答のうち git を叩いて作る部分。 */
interface RepoGitState {
  gitMode: 'none' | 'subdir' | 'root';
  worktrees: Array<git.WorktreeInfo & { status: git.BranchStatus | null }>;
  error: string | null;
}

interface RepoEntry {
  cache: SnapshotCache<RepoGitState>;
  /**
   * 直近の計算結果を長く持ってよいか: 監視が全部張れていて、かつ結果に失敗が混じっていない。
   * 失敗 (ロック競合などの一時的なものを含む) を長く見せ続けないため、混じっていれば短命にする。
   */
  longLived: boolean;
  watchedTtlMs: number;
  /**
   * キャッシュに載った直近の結果 (監視の見逃しを数えるための比較対象)。
   * epoch はその時点の cache の世代 — 次の計算まで世代が動いていなければ、その間に
   * 無効化は 1 度も無かった (= 時間切れで計算し直した) と分かる。
   */
  kept: { json: string; epoch: number } | null;
  /** この repo の共通 git ディレクトリー (canonicalCommonDir)。計算するまでは null = 変異のたびに無効化する。 */
  commonDir: string | null;
}

const repoEntries = new Map<string /* repoId */, RepoEntry>();

function repoEntry(id: string): RepoEntry {
  let entry = repoEntries.get(id);
  if (!entry) {
    const created: RepoEntry = {
      cache: createSnapshotCache({ ttlMs: () => (created.longLived ? created.watchedTtlMs : REPOS_TTL_MS) }),
      longLived: false,
      watchedTtlMs: REPOS_WATCHED_TTL_MS + Math.random() * REPOS_WATCHED_TTL_SPREAD_MS,
      kept: null,
      commonDir: null,
    };
    repoEntries.set(id, created);
    entry = created;
  }
  return entry;
}

// MORI_REPOS_TRACE=1: どの repo を、何をきっかけに計算し直したかをコンソールに出す
// (「この repo だけ毎回 git が走る」の調査用。MORI_LSP_TRACE と同じ流儀)。
const REPOS_TRACE = process.env.MORI_REPOS_TRACE === '1';
function traceRepos(id: string, message: string): void {
  if (REPOS_TRACE) console.log(`[repos] ${config.getRepo(id)?.name ?? id}: ${message}`);
}

const repoWatch = createRepoWatch({
  onChange: (id, cause) => {
    traceRepos(id, `changed (${cause})`);
    repoEntries.get(id)?.cache.invalidate();
  },
});

function dropRepoEntry(id: string): void {
  repoWatch.drop(id);
  repoEntries.delete(id);
}

/** target (共通 git ディレクトリー) を共有する repo を無効化する。null なら全 repo。 */
function invalidateRepos(target: string | null): void {
  for (const entry of repoEntries.values()) {
    if (target === null || entry.commonDir === null || entry.commonDir === target) entry.cache.invalidate();
  }
}

// 無効化しない非 GET。**高頻度で、かつ git 状態を変えないもの**だけを載せる
// (載せないと、その頻度でキャッシュが全滅して対策そのものが死ぬ)。
//
// /api/agent-events は Claude Code の hook 受け口で、ツール呼び出しごとにエージェントから
// 飛んでくる。安全な根拠は 2 つあり、両方必要:
//   (1) ハンドラーは ptyManager.applyHookEvent を呼ぶだけで git 状態を一切変えない。
//   (2) agent フィールドはキャッシュに載せず withAgentStatus が毎レスポンス合成する。
// **(2) と対で成立する除外**なので、agent をキャッシュに載せる変更をするなら
// この除外も同時に外すこと (computeRepoGitState のコメント参照)。
// /api/agent-decisions は同じ hook 受け口の保留版 (人が答えるまで応答しない。git 状態は変えない)。
//
// /api/metrics/ingest はクライアントのメトリクスのバッチ。ハンドラーは記録を
// ~/.mori/metrics へ書くだけ。メトリクスが有効な間は開いているタブごとに 15 秒おきに届き、
// 実運用では非 GET の 94% を占めていた (28 時間で 6919 回)。
const EPOCH_EXEMPT = new Set(['/api/agent-events', '/api/agent-decisions', '/api/metrics/ingest']);

app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (EPOCH_EXEMPT.has(req.path)) return next();

  // 無効化するのは、リクエストが触る repo (同じ .git を共有する repo) だけ。どこを触るか
  // 確定できないリクエストは全 repo。全 repo を毎回捨てていた頃は、stage を 6 回続けると
  // 6 回とも 25 repo 分 (git 約 60 本) を計算し直し、直後の /api/repos が中央値 9 秒・
  // 最大 29 秒かかっていた。変異の約 4 割はターミナルの開閉など git と無関係だった (2026-12-14)。
  const target = mutationCommonDir(req.body);

  // (1) 変異の開始。これで「変異の最中に始まった計算」がキャッシュに載らなくなる。
  invalidateRepos(target);

  // (2) レスポンス送出の直前に同期で進める。res.on('finish') を使わないのは、
  // finish がソケット書き込みのコールバック由来で、クライアントが本文を受け取って
  // 次の GET /api/repos を投げるほうが先になり得るため。res.json / res.status().json は
  // すべて res.end に集約されるので、パッチ 1 箇所で全ルートを覆える。
  // close は「res.end に到達しなかった (中断・クラッシュ)」場合の保険で、
  // 通常経路では bumped ガードにより二重に進まない。
  let bumped = false;
  const bump = () => {
    if (bumped) return;
    bumped = true;
    invalidateRepos(target);
  };
  const originalEnd = res.end.bind(res) as (...args: unknown[]) => unknown;
  res.end = function patchedEnd(...args: unknown[]) {
    bump();
    return originalEnd(...args);
  } as unknown as typeof res.end;
  res.on('close', bump);

  next();
});

// ターミナル/Agent SDK に渡す「OS 既定の環境」をここで一度だけ構築してキャッシュする。
// セッション生成は同期処理なので、遅延構築にすると起動直後の 1 本目だけ
// フォールバック env になるレースが生まれる。実測で約 2 秒の同期コスト。
warmTerminalEnv();

const ptyManager = new PtyManager(PORT);
const timelineStore = new TimelineStore(timelineDbPath(config.CONFIG_DIR));
// タイムラインの保存と配信。PTY (トランスクリプトの tail) と SDK チャット (メッセージ直取り) が共有する
const timeline: TimelineDeps = {
  store: timelineStore,
  onReport: (report) => broadcastEvent({ type: 'report', report }),
};
const ptyCapture = new PtyCapture(timeline, (term) => ptyManager.originOf(term));
const ptyChat = new PtyChat(ptyManager);
const agentManager = new AgentSessionManager(timeline);

// 言語サーバー設定は接続/起動のたびに config.json を読む (vnc と同じ: 破損時は既定値で続行)。
let warnedLspConfig = false;
function lspConfig(): LspConfig {
  let value: unknown;
  try {
    value = config.loadConfig().lsp;
  } catch {
    value = undefined;
  }
  const check = checkLspConfig(value);
  if (check.ok) return check.config;
  if (!warnedLspConfig) {
    warnedLspConfig = true;
    console.warn(`[mori] config.json の lsp を無視します: ${check.error}`);
  }
  return structuredClone(LSP_DEFAULT_CONFIG);
}
const lspHost = new LspHost({ configFor: (id) => lspConfig()[id] });

let warnedDebugConfig = false;
function debugConfig(): DebugConfig {
  let value: unknown;
  try {
    value = config.loadConfig().debug;
  } catch {
    value = undefined;
  }
  const check = checkDebugConfig(value);
  if (check.ok) return check.config;
  if (!warnedDebugConfig) {
    warnedDebugConfig = true;
    console.warn(`[mori] config.json の debug を無視します: ${check.error}`);
  }
  return structuredClone(DEBUG_DEFAULT_CONFIG);
}
/** 自動ダウンロードしたデバッグアダプターの置き場 */
const TOOLS_DIR = path.join(config.CONFIG_DIR, 'tools');

// メトリクス収集 (既定 off)。MORI_METRICS=dev|anon か config.json の metrics.tier で有効化。
// off のときはタイマーもファイルも作らない。
initMetrics({
  stats: () => ({ ...ptyManager.stats(), ...agentManager.stats(), wsEvents: eventsSocketCount() }),
  log: (message) => console.log(`[mori] ${message}`),
});

// worktree の集約ステータスは PTY と chat (SDK) の両セッションを合算する
function agentStatusFor(cwd: string) {
  return aggregateStatus([...ptyManager.list(cwd), ...agentManager.list(cwd)]);
}

function asyncHandler(
  fn: (req: express.Request, res: express.Response) => Promise<void>,
): express.RequestHandler {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    });
  };
}

// Express 5 (path-to-regexp v8) は繰り返しパラメーター (:foo+ / *splat) を持てるため、
// req.params の値の型が string | string[] に広がった。このサーバーが登録するルートは
// 単一値の :id しか使わず配列で来ることは無いが、型を絞るためここを通す。
function pathParam(req: express.Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function requireRepo(req: express.Request): config.RepoConfig {
  const repo = config.getRepo(pathParam(req, 'id'));
  if (!repo) throw new Error('リポジトリーが見つかりません');
  return repo;
}

// child が parent 自身または parent 配下かどうか(Windows の大文字小文字・ドライブレターは
// path.relative が吸収する)
function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function queryStr(req: express.Request, name: string): string {
  const value = req.query[name];
  if (typeof value !== 'string' || !value) throw new Error(`クエリパラメーター ${name} が必要です`);
  return value;
}

// ---- repos -----------------------------------------------------------------

// アクティブな repo の worktree を走査したときのパス配列(= 実際に PTY セッションの cwd になり得る
// 場所)をここに憶えておく。アーカイブ済み repo は GET /api/repos で git を一切呼ばないため、
// worktree 一覧を返せない代わりにここから前回値を返す(client の locateSession Tier2 が使う)。
// 永続化しない・git を呼ばない。寿命は PTY セッションと一致する(サーバー再起動でセッションも
// 消えるためキャッシュが空でも問題にならない)。
const worktreeCache = new Map<string /* repoId */, string[] /* worktree paths */>();

function toRepoMeta(
  repos: config.RepoConfig[],
): Array<{ id: string; pinned: boolean; archived: boolean; group: string | null }> {
  return repos.map((r) => ({
    id: r.id,
    pinned: r.pinned === true,
    archived: r.archived === true,
    group: r.group ?? null,
  }));
}

function toGroupMeta(groups: config.RepoGroupConfig[]): Array<{ id: string; name: string }> {
  return groups.map((g) => ({ id: g.id, name: g.name }));
}

// サイドバーの並び・所属を変えるルート共通の応答。成功時は repos (RepoMeta[]) と groups を
// 必ず両方返す — クライアントは 1 つの適用関数で済み、グループ削除のように両方が変わる操作でも
// 取りこぼさない。検証エラーは 400 (asyncHandler は常に 500 なので使わない。pj-git-route 定石)。
function sendLayout(res: express.Response, result: config.LayoutResult): void {
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ repos: toRepoMeta(result.repos), groups: toGroupMeta(result.groups) });
}

// repo 1 つぶんの「git を叩いて作る部分」(worktree 一覧と各 worktree の status) を組み立てる。
// エージェント状態 (agent フィールド) はここに含めない — withAgentStatus が
// レスポンスごとに合成する。
//
// なぜ分けるか: agent は PTY/SDK のイベントで変わり HTTP を通らないため、
// reposSnapshot の鮮度保証 (epoch) では追えない。一方 agentStatusFor は
// プロセス起動を伴わない in-memory 参照なので、キャッシュに載せず毎回合成すれば
// 「キャッシュのせいでステータスが古い」という問題自体が消える。
// **この決定は EPOCH_EXEMPT (/api/agent-events を epoch bump から除外すること) と
// 一蓮托生**で、片方だけ変えてはいけない (EPOCH_EXEMPT のコメント参照)。
const repoGitCalls = metrics.counter('repos.poll.gitCalls'); // この更新のために起動した git の数
const repoWatchMissed = metrics.counter('repos.watch.missed');

async function computeRepoGitState(repo: { id: string; path: string }, entry: RepoEntry): Promise<RepoGitState> {
  const epochAtStart = entry.cache.stats().epoch;
  traceRepos(repo.id, entry.kept?.epoch === epochAtStart ? 'compute (expired)' : 'compute');
  // 「これから計算する」の合図。以後に届いた変化は、この計算の結果をキャッシュさせない。
  repoWatch.arm(repo.id);
  if (!fs.existsSync(repo.path)) {
    repoWatch.drop(repo.id);
    entry.longLived = false;
    entry.kept = null;
    return { gitMode: 'none', worktrees: [], error: `ディレクトリーが存在しません: ${repo.path}` };
  }
  const gitRoot = git.resolveGitRoot(repo.path);
  const root = gitRoot ?? repo.path;
  // 計算より先に監視を始め、計算中に起きた変化を取りこぼさない。root の再帰監視は .git も覆うので、
  // 全 worktree の HEAD / index / refs の変化はここで拾える。linked worktree の作業ツリーは
  // 一覧が出てから下で足す (初回の計算中に linked 側の作業ツリーだけが変わった場合は、時間切れまで
  // 気づけない。2 回目以降は既に張ってある)。
  repoWatch.sync(repo.id, [root], false);

  let state: RepoGitState;
  let watchDirs = [root];
  // status の取得に失敗した worktree がある。一時的な失敗 (ロック競合など) を長く見せ続けないよう、
  // その結果は長持ちさせない。
  let failed = false;
  if (!gitRoot) {
    // none: git リポジトリーではない
    const pseudo = {
      path: repo.path, head: '', branch: null as string | null, isMain: true, locked: false,
      status: null as git.BranchStatus | null,
    };
    worktreeCache.set(repo.id, [pseudo.path]);
    state = { gitMode: 'none', worktrees: [pseudo], error: null };
  } else if (gitRoot !== repo.path) {
    // subdir: git リポジトリー下位のディレクトリー。Git タブは repo 全体スコープ
    try {
      repoGitCalls.add(2);
      const all = await git.listWorktrees(repo.path); // cwd=subdir でも repo 全体を返す
      const container = all
        .filter((wt) => contains(wt.path, repo.path))
        .sort((a, b) => b.path.length - a.path.length)[0]; // ネスト worktree は最深を採用
      let status: git.BranchStatus | null = null;
      try {
        status = await git.getBranchStatus(repo.path);
      } catch {
        failed = true; // 破損時
      }
      const worktree = {
        path: repo.path, head: container?.head ?? '', branch: container?.branch ?? null,
        isMain: true /* 削除✕を出さない */, locked: container?.locked ?? false,
        status,
      };
      worktreeCache.set(repo.id, [worktree.path]);
      state = { gitMode: 'subdir', worktrees: [worktree], error: null };
    } catch (e) {
      state = { gitMode: 'subdir', worktrees: [], error: e instanceof Error ? e.message : String(e) };
    }
  } else {
    try {
      repoGitCalls.add();
      const worktrees = await git.listWorktrees(repo.path);
      const detailed = await Promise.all(
        worktrees.map(async (wt) => {
          let status: git.BranchStatus | null = null;
          // ディレクトリーが消えた worktree (prune 待ち) に git を起動しても必ず失敗する。
          // 先に存在を見て、無駄なプロセス起動を 1 つ省く。
          if (fs.existsSync(wt.path)) {
            try {
              repoGitCalls.add();
              status = await git.getBranchStatus(wt.path);
            } catch {
              failed = true; // worktree directory may be missing/prunable
            }
          }
          return { ...wt, status };
        }),
      );
      worktreeCache.set(repo.id, detailed.map((wt) => wt.path));
      state = { gitMode: 'root', worktrees: detailed, error: null };
      watchDirs = detailed.map((wt) => wt.path).filter((p) => fs.existsSync(p));
    } catch (e) {
      state = { gitMode: 'root', worktrees: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  if (repoEntries.get(repo.id) !== entry) {
    // 計算中に登録を外された。監視を張り直すと誰にも閉じられずに残る。
    repoWatch.drop(repo.id);
    return state;
  }
  // .git が repo の外にある構成 (linked worktree を repo として登録した・submodule) では、
  // refs の実体があるディレクトリーも見る。repo の中にあれば repoWatch が親の監視にまとめる。
  const commonDir = gitRoot ? git.resolveGitCommonDir(gitRoot) : null;
  if (commonDir) watchDirs.push(commonDir);
  const watched = repoWatch.sync(repo.id, watchDirs, true);
  entry.commonDir = gitRoot ? canonicalCommonDir(gitRoot) : null;

  // 監視の見逃しを数える: 前回の結果を長持ちさせていて、そこから 1 度も無効化されていない
  // (= 時間切れで計算し直した) のに、結果が変わっていた。これが 0 のままなら
  // REPOS_WATCHED_TTL_MS は伸ばしてよい。
  const json = JSON.stringify(state);
  const untouched = entry.cache.stats().epoch === epochAtStart; // 計算中にも無効化されていない
  if (entry.longLived && entry.kept !== null && entry.kept.epoch === epochAtStart && untouched && entry.kept.json !== json) {
    repoWatchMissed.add();
    traceRepos(repo.id, 'MISSED: the result changed without a watch event');
  }
  // 計算中に無効化された結果はキャッシュに載らない (reposSnapshot)。比較対象にもしない。
  entry.kept = untouched ? { json, epoch: epochAtStart } : null;
  entry.longLived = watched && !failed && state.error === null;
  return state;
}

async function computeReposSkeleton() {
  const { repos } = config.loadConfig();
  // 登録を外された・アーカイブされた repo のキャッシュと監視を片付ける
  const active = new Set(repos.filter((r) => r.archived !== true).map((r) => r.id));
  for (const id of [...repoEntries.keys()]) {
    if (!active.has(id)) dropRepoEntry(id);
  }
  return await Promise.all(
    repos.map(async (raw) => {
      // group は「キーが無い」ではなく必ず string | null で返す。以降の分岐はどれも
      // `...repo` を spread するので、ここで 1 回足せば全分岐に乗る。
      const repo = { ...raw, group: raw.group ?? null };
      // アーカイブ済みは git を一切呼ばない(fs.existsSync も resolveGitRoot も listWorktrees も
      // getBranchStatus も呼ばない)。返す形は 7 キーちょうど固定。
      if (repo.archived === true) {
        return {
          id: repo.id,
          path: repo.path,
          name: repo.name,
          pinned: false,
          archived: true as const,
          group: repo.group,
          knownWorktreePaths: worktreeCache.get(repo.id) ?? [],
        };
      }
      const entry = repoEntry(repo.id);
      // runInBackground: この更新の git は、コミットや差分表示のような対話操作に枠を譲る。
      const state = await entry.cache.get(() => git.runInBackground(() => computeRepoGitState(repo, entry)));
      // キーの並び (repo の項目 → pinned → archived → gitMode → worktrees → error) は変えない。
      // client の lastReposJson 比較と Express の ETag が応答の文字列そのものを見ている。
      return {
        ...repo, pinned: repo.pinned === true, archived: false as const,
        gitMode: state.gitMode, worktrees: state.worktrees, error: state.error,
      };
    }),
  );
}

export type ReposSkeleton = Awaited<ReturnType<typeof computeReposSkeleton>>;

/**
 * スケルトンに agent フィールドを合成してレスポンス本体を作る。
 *
 * - キャッシュされたスケルトンは同時レスポンス間で共有されるため、**必ずスプレッドで
 *   コピーする**(破壊的代入はそのままデータ競合になる)。
 * - アーカイブ済み repo は「キー 7 個ちょうど・worktrees なし」が
 *   client/src/types.ts の ArchivedRepo との契約なので素通しする。
 * - スプレッド後に agent を足す順序は分割前と同じ(worktree オブジェクトの末尾)。
 *   既存キーを上書きしても挿入位置は変わらないため、JSON のキー順は分割前と一致する
 *   (client の lastReposJson 比較と Express の ETag が同じ文字列を見続けるために重要)。
 */
function withAgentStatus(skeleton: ReposSkeleton) {
  return skeleton.map((repo) =>
    'worktrees' in repo
      ? { ...repo, worktrees: repo.worktrees.map((wt) => ({ ...wt, agent: agentStatusFor(wt.path) })) }
      : repo,
  );
}

app.get('/api/repos', asyncHandler(async (_req, res) => {
  const result = withAgentStatus(await computeReposSkeleton());
  // ムダな処理の指標: ポーリングに対して応答が前回と同一だった割合 (agent 合成後の本体で比較する。
  // キャッシュに乗った分も「同一」として現れる)。ハッシュは応答 JSON の FNV-1a で、内容は残さない。
  // 実際に git を起動した数は repos.poll.gitCalls に出る。
  if (metrics.enabled) {
    const hash = fnv1a(JSON.stringify(result));
    metrics.count(hash === lastReposHash ? 'repos.poll.unchanged' : 'repos.poll.changed');
    lastReposHash = hash;
  }
  res.json(result);
}));

let lastReposHash = 0;
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

app.post('/api/repos', asyncHandler(async (req, res) => {
  const repoPath = String(req.body.path ?? '');
  if (!repoPath) throw new Error('path が必要です');
  res.json(config.addRepo(repoPath));
}));

app.delete('/api/repos/:id', asyncHandler(async (req, res) => {
  config.removeRepo(pathParam(req, 'id'));
  worktreeCache.delete(pathParam(req, 'id'));
  dropRepoEntry(pathParam(req, 'id'));
  res.json({ ok: true });
}));

// 並び替え。突合(未知 id 除去・欠落 id 末尾追加・重複排除)は config.reorderRepos(内部で
// repoOrder.ts の reconcileOrder) に委譲する。400 を返す必要があるため asyncHandler(常に 500)
// ではなく自前ラップにする(pj-git-route 定石)。
//
// body.move ({ id, group?, pinned? }) があれば、その 1 件の所属グループ / ピン留めも同じ
// 書き込みで変える。DnD で別のグループへ落とす操作は「所属 + 位置」が 1 手なので、
// 2 リクエストに分けない (片方だけ保存された状態を作らないため)。
app.put('/api/repos/order', (req, res) => {
  sendLayout(res, config.reorderRepos(req.body?.order, req.body?.move));
});

// ピン留め/アーカイブの更新。未知 id は 404、検証エラー(非 boolean・両方同時指定)は 400。
// id の存在は config.getRepo で先に確認する(applyFlags の ok:false は理由を問わず 1 種類の
// エラー文字列しか返さないため、呼び出し側で 404/400 を切り分けるにはここで先に判定するのが
// 一番簡潔)。
app.patch('/api/repos/:id', (req, res) => {
  if (!config.getRepo(req.params.id)) {
    res.status(404).json({ error: 'リポジトリーが見つかりません' });
    return;
  }
  const { pinned, archived } = (req.body ?? {}) as { pinned?: unknown; archived?: unknown };
  sendLayout(res, config.setRepoFlags(req.params.id, { pinned, archived }));
});

// ---- グループ (サイドバーで repo をまとめる単位) -----------------------------
//
// 定義は config.json の groups、所属は repo 側の group。検証と変換は server/repoGroups.ts の
// 純関数にあり、ここは HTTP の形に合わせるだけ。GET /api/repos と分けているのは、あちらが
// git を数十プロセス起動する重い応答で、グループ一覧 (config.json を読むだけ) を
// その待ち時間に付き合わせないため。

app.get('/api/repo-groups', asyncHandler(async (_req, res) => {
  res.json(toGroupMeta(config.listGroups()));
}));

app.post('/api/repo-groups', (req, res) => {
  sendLayout(res, config.createGroup(req.body?.name));
});

// 固定セグメントの order を :id より先に登録する (メソッドが違うので実際には衝突しないが、
// 後から同じメソッドを足したときに黙って :id へ吸われないようにする)。
app.put('/api/repo-groups/order', (req, res) => {
  sendLayout(res, config.reorderGroups(req.body?.order));
});

app.patch('/api/repo-groups/:id', (req, res) => {
  if (!config.listGroups().some((g) => g.id === req.params.id)) {
    res.status(404).json({ error: 'グループが見つかりません' });
    return;
  }
  sendLayout(res, config.renameGroup(req.params.id, req.body?.name));
});

app.delete('/api/repo-groups/:id', (req, res) => {
  if (!config.listGroups().some((g) => g.id === req.params.id)) {
    res.status(404).json({ error: 'グループが見つかりません' });
    return;
  }
  sendLayout(res, config.deleteGroup(req.params.id));
});

app.get('/api/repos/:id/branches', asyncHandler(async (req, res) => {
  const repo = requireRepo(req);
  res.json(await git.listBranches(repo.path));
}));

// ---- settings --------------------------------------------------------------

app.get('/api/settings', (_req, res) => {
  // homeDir は読み取り専用の追加情報 (PUT の対象外)。どの worktree にも属さない
  // 一時ターミナルの cwd をクライアントが知るために要る。
  res.json({ worktreeLayout: config.getWorktreeLayout(), homeDir });
});

// 400 を返す必要があるため asyncHandler(常に 500) ではなく自前ラップにする(pj-git-route 定石)。
app.put('/api/settings', (req, res) => {
  const result = config.setWorktreeLayout((req.body ?? {}).worktreeLayout);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ worktreeLayout: result.layout });
});

// ---- worktrees -------------------------------------------------------------

app.post('/api/repos/:id/worktrees', asyncHandler(async (req, res) => {
  const repo = requireRepo(req);
  const { branch, newBranch, base } = req.body as {
    branch?: string;
    newBranch?: string;
    base?: string;
  };
  let worktreePath = String(req.body.path ?? '');
  if (!worktreePath) {
    worktreePath = config.worktreeDefaultPath(
      repo.path,
      repo.name,
      newBranch || branch || 'detached',
      config.getWorktreeLayout(),
    );
  }
  await git.addWorktree(repo.path, worktreePath, { branch, newBranch, base });
  res.json({ ok: true, path: worktreePath });
}));

app.delete('/api/repos/:id/worktrees', asyncHandler(async (req, res) => {
  const repo = requireRepo(req);
  const worktreePath = queryStr(req, 'path');
  // 任意パスのセッションを殺せないよう、登録済み worktree に限る
  const known = (await git.listWorktrees(repo.path)).some((wt) => normalizePath(wt.path) === normalizePath(worktreePath));
  if (!known) throw new Error(`登録されていない worktree です: ${worktreePath}`);
  // Windows は cwd にしているプロセスがいる間そのディレクトリーを rmdir できない。git は中身と
  // .git/worktrees/<id> を消した後にルートで失敗し、空ディレクトリーだけ残る (登録は消える)。
  // 先に、この worktree を cwd にする LS / 端末 / agent を落とす
  await releaseCwd(worktreePath);
  await git.removeWorktree(repo.path, worktreePath, req.query.force === '1');
  res.json({ ok: true });
}));

async function releaseCwd(dir: string): Promise<void> {
  // ponytail: PTY の kill は ConPTY を閉じるのでシェル配下も落ちるが、detached な孫プロセスや
  // 外部ターミナルの cwd までは追わない。残っていれば従来どおり git のエラーが出る
  // chat の再開用の記録も消す (worktree ごと無くなるので再開先が無い)
  for (const s of [...ptyManager.list(dir), ...agentManager.list(dir)]) ptyManager.kill(s.id) || agentManager.kill(s.id, { discard: true });
  // 監視のハンドルも先に手放す (消えたディレクトリーの監視はイベントを吐き続ける。repoWatch.ts)
  repoWatch.releaseUnder(dir);
  const gone = () => ptyManager.list(dir).length === 0 && agentManager.list(dir).length === 0;
  await Promise.all([lspHost.stopUnder(dir), waitFor(gone, 5_000)]);
}

/** 50ms 間隔で cond を待つ。timeoutMs を超えたら諦めて返る */
function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => (cond() || Date.now() >= deadline ? resolve() : setTimeout(tick, 50));
    tick();
  });
}

// ---- git inspection (dir = any worktree path) -------------------------------

function requireKnownDir(req: express.Request): string {
  const dir = queryStr(req, 'dir');
  if (!fs.existsSync(dir)) throw new Error(`ディレクトリーが存在しません: ${dir}`);
  // git status/log 等は worktree root 相対で解釈されるため、subdir 登録時は git root に正規化する
  // (root 登録なら恒等変換)
  return git.resolveGitRoot(dir) ?? dir;
}

// path はファイルツリーの右クリック「ファイルの履歴...」(6.3) 由来、または history グラフ
// ツールバーの検索欄 (6.4, follow なし) 由来の自由入力。空/非文字列/先頭 `-` を弾くのは
// tag-create 等と同じ理由 (危険オプションは全て先頭 `-`) — `typeof !== 'string'` を先に見るのは
// 配列 body ([`"a","b"`] 的な化け) 対策 (6.1 で実測済みの罠と同じ)。
// author/grep (6.4) は `--author=<値>` / `--grep=<値>` の単一トークン埋め込みが防壁になる
// (git.ts の getLog 参照。値の先頭が `-` でも独立オプションに化けないことを実 git で確認済み)
// ため、非文字列のみを拒否し先頭 `-` は許容する (invalidFilterValue)。
// このためだけに asyncHandler (常に 500) ではなく自前ラップにする。ref/all/dir 自体の検証は
// このタスクの対象外 (既存のまま — 500 経路も含めて変更しない)。
app.get('/api/git/log', (req, res) => {
  handleLog(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

function invalidFilterValue(value: unknown): boolean {
  return value !== undefined && typeof value !== 'string';
}

async function handleLog(req: express.Request, res: express.Response): Promise<void> {
  const dir = requireKnownDir(req);
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const pathParam = req.query.path;
  if (pathParam !== undefined && (typeof pathParam !== 'string' || !pathParam || pathParam.startsWith('-'))) {
    res.status(400).json({ error: `不正な path です: ${JSON.stringify(pathParam)}` });
    return;
  }
  const authorParam = req.query.author;
  if (invalidFilterValue(authorParam)) {
    res.status(400).json({ error: `不正な author です: ${JSON.stringify(authorParam)}` });
    return;
  }
  const grepParam = req.query.grep;
  if (invalidFilterValue(grepParam)) {
    res.status(400).json({ error: `不正な grep です: ${JSON.stringify(grepParam)}` });
    return;
  }
  res.json(
    await git.getLog(dir, limit, {
      ref: typeof req.query.ref === 'string' ? req.query.ref : undefined,
      all: req.query.all === '1',
      path: typeof pathParam === 'string' ? pathParam : undefined,
      follow: req.query.follow === '1',
      author: typeof authorParam === 'string' && authorParam ? authorParam : undefined,
      grep: typeof grepParam === 'string' && grepParam ? grepParam : undefined,
    }),
  );
}

app.get('/api/git/commit', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  const hash = queryStr(req, 'hash');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('不正なコミットハッシュです');
  res.json({ text: await git.getCommitDetail(dir, hash) });
}));

app.get('/api/git/status', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  // git は status の 1 本だけ。merging / operation は git-dir のファイルを見る。
  const { branch, files } = await git.getStatus(dir);
  res.json({
    branch,
    files,
    merging: await git.isMerging(dir), // 後方互換のため維持(新規実装は operation を見ること)
    operation: await git.getOperationState(dir),
  });
}));

// Original/modified content pair for Monaco DiffEditor.
//   scope=worktree: index vs working tree
//   scope=staged:   HEAD vs index
//   scope=commit:   parent vs commit (requires hash)
//
// 両側を **バイト列**で取り、decodeDiffPair (server/diffEncoding.ts) で「片側だけ検出 →
// 同じエンコーディングで両側デコード」する。旧実装は作業ツリーを 'utf8' 固定・blob を
// runGit(UTF-8 デコード)で読んでいたため、Shift_JIS 等が文字化けしていた。Git パネルの
// 右側は編集・保存できる (DiffPane の editable) ので、化けたまま保存するとファイルを壊す。
//
// scope=worktree の original(index の blob)だけ filters を立てる: 相手が作業ツリーの
// 実ファイルなので、core.autocrlf / smudge フィルター適用後の形で比べないと全行が変更に
// なる (git.ts の getFileAtRevBuffer のコメントに実測値)。blob 同士を比べる staged/commit は
// 両側とも生 blob なので立てない。
app.get('/api/git/diff-pair', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  const filePath = queryStr(req, 'path');
  const scope = queryStr(req, 'scope');
  const origPath = typeof req.query.origPath === 'string' ? req.query.origPath : filePath;
  let originalBuf: Buffer | null;
  let modifiedBuf: Buffer | null;
  let modifiedMissing = false;
  if (scope === 'commit') {
    const hash = queryStr(req, 'hash');
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('不正なコミットハッシュです');
    originalBuf = await git.getFileAtRevBuffer(dir, `${hash}^`, origPath);
    modifiedBuf = await git.getFileAtRevBuffer(dir, hash, filePath);
  } else if (scope === 'staged') {
    originalBuf = await git.getFileAtRevBuffer(dir, 'HEAD', origPath);
    modifiedBuf = await git.getFileAtRevBuffer(dir, ':0', filePath);
  } else if (scope === 'worktree') {
    originalBuf = await git.getFileAtRevBuffer(dir, ':0', origPath, { filters: true });
    try {
      // safeResolve: path は自由入力なので dir の外を読ませない (旧実装は path.join のみ)。
      modifiedBuf = fs.readFileSync(files.safeResolve(dir, filePath));
    } catch {
      modifiedBuf = null; // deleted from the working tree
      modifiedMissing = true;
    }
  } else if (scope === 'conflict-ours' || scope === 'conflict-theirs') {
    // 競合中の index stage: :1=base(共通祖先) / :2=ours(HEAD) / :3=theirs(MERGE_HEAD)。
    // ConflictResolvePane の 3 画面マージエディター上段 (base→ours / base→theirs の diff) 用。
    // blob 同士の比較なので filters は立てない (scope=staged と同じ理由。git.ts の
    // getFileAtRevBuffer のコメントに実測値)。add/add 競合では :1 が無く null → 全行追加
    // として表示される (期待どおり)。競合が解決済みなら :2/:3 とも null で両側空になる。
    originalBuf = await git.getFileAtRevBuffer(dir, ':1', origPath);
    modifiedBuf = await git.getFileAtRevBuffer(dir, scope === 'conflict-ours' ? ':2' : ':3', filePath);
  } else {
    throw new Error(`不正な scope です: ${scope}`);
  }
  // encoding クエリはステータスバーの「エンコーディングを指定して再読み込み」由来。
  // 未知の名前は encoding.ts の normalizeEncoding が例外にする (asyncHandler が 500)。
  const forced =
    typeof req.query.encoding === 'string' && req.query.encoding ? req.query.encoding : undefined;
  const pair = diffEncoding.decodeDiffPair(originalBuf, modifiedBuf, 'modified', forced);
  res.json({
    original: pair.original,
    modified: pair.modified,
    binary: pair.binary,
    tooLarge: pair.tooLarge,
    encoding: pair.encoding,
    hasBom: pair.hasBom,
    modifiedMissing,
  });
}));

// ファイルパネルのガター差分 (VS Code の dirty diff 相当) の比較基準。
// index (`:0:<path>`) の内容を、作業ツリーのファイルと**同じ形**(filters 適用後)・
// 同じエンコーディングで返す。
//
// diff-pair を流用しない理由: あちらは「無い」と「空」をどちらも '' で返すため、
// **未追跡ファイルが「全行追加」に見えてしまう**。ここでは tracked で区別する。
// 400 を返すので asyncHandler (常に 500) ではなく自前ラップにする。
app.get('/api/git/index-content', (req, res) => {
  handleIndexContent(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleIndexContent(req: express.Request, res: express.Response): Promise<void> {
  // typeof を先に見る (?path=a&path=b で string[] に化けるのを弾く。6.1 で実測済みの罠)。
  const rel = req.query.path;
  if (typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: `不正な path です: ${JSON.stringify(rel)}` });
    return;
  }
  const dir = requireKnownDir(req);
  const blob = await git.getFileAtRevBuffer(dir, ':0', rel, { filters: true });
  if (!blob) {
    // 未追跡 / index から削除済み / tree 外。装飾を一切出さないための印。
    res.json({ content: null, encoding: null, tracked: false, binary: false, tooLarge: false });
    return;
  }
  // エンコーディングは blob 側で検出する (filters 適用済みなので作業ツリーと同じバイト列)。
  const decoded = diffEncoding.decodeDiffPair(blob, null, 'original');
  res.json({
    content: decoded.binary || decoded.tooLarge ? null : decoded.original,
    encoding: decoded.encoding,
    tracked: true,
    binary: decoded.binary,
    tooLarge: decoded.tooLarge,
  });
}

// ファイルの行単位 blame(6.5)。ファイルツリー「ファイルの履歴...」の隣に足す読み取り専用機能。
// path はファイルツリー右クリック由来の自由入力(GET /api/git/log の path と同じ扱い) —
// `typeof !== 'string'` を先に見るのは配列 body ([`"a","b"`] 的な化け) 対策(6.1 で実測済みの罠)、
// 空/先頭 `-` 拒否が主防壁(危険オプションは全て先頭 `-`)。rev は既存のコミットハッシュ系ルート
// (commit/commit-files/commit-message/diff-pair scope=commit)と同じ `/^[0-9a-f]{4,40}$/i`
// ホワイトリスト — ブランチ名等の自由形式は許容しない(rev はハッシュのみを渡す設計のため、
// ホワイトリストで完全に閉じられる。先頭 `-` 拒否だけに頼るブランチ名系ルートより防御が強い)。
// この検証のため asyncHandler(常に 500)ではなく自前ラップにする。git.getBlame は読み取り専用
// (index/worktree を一切変更しない)。
app.get('/api/git/blame', (req, res) => {
  handleBlame(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleBlame(req: express.Request, res: express.Response): Promise<void> {
  const dir = requireKnownDir(req);
  const filePath = req.query.path;
  if (typeof filePath !== 'string' || !filePath || filePath.startsWith('-')) {
    res.status(400).json({ error: `不正な path です: ${JSON.stringify(filePath)}` });
    return;
  }
  const revParam = req.query.rev;
  if (revParam !== undefined && (typeof revParam !== 'string' || !/^[0-9a-f]{4,40}$/i.test(revParam))) {
    res.status(400).json({ error: `不正な rev です: ${JSON.stringify(revParam)}` });
    return;
  }
  res.json(await git.getBlame(dir, filePath, typeof revParam === 'string' ? revParam : undefined));
}

app.get('/api/git/commit-files', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  const hash = queryStr(req, 'hash');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('不正なコミットハッシュです');
  res.json(await git.getCommitFiles(dir, hash));
}));

app.get('/api/git/commit-message', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  const hash = queryStr(req, 'hash');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('不正なコミットハッシュです');
  res.json({ message: await git.getCommitMessage(dir, hash) });
}));

app.get('/api/git/diff', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  res.json({
    text: await git.getDiff(dir, {
      path: typeof req.query.path === 'string' ? req.query.path : undefined,
      staged: req.query.staged === '1',
      untracked: req.query.untracked === '1',
    }),
  });
}));

// ハンク単位/行単位ステージ UI 用。scope=worktree: index vs working tree(git diff)、
// scope=staged: HEAD vs index(git diff --cached)。表示用なので utf8 文字列化でよい —
// ハンク境界(および各ハンク内の行の分割位置)は '\n' と行頭 '@@ ' の出現位置だけで決まるため、
// apply-hunks 側の latin1 パースと hunkCount だけでなく各ハンクの hunk.lines.length・
// 行インデックスの対応も一致する(UTF-8 でも Shift_JIS 系マルチバイト文字でも、後続バイトの
// 値域は ASCII の '\n'(0x0A)や '@','space'(0x40,0x20)と重ならないため)。この不変条件により
// このレスポンスの hunk.lines 配列への添字を、POST /api/git/apply-hunks の
// expectedHunkCount・lines(行単位選択)にそのまま使ってよい。
app.get('/api/git/diff-hunks', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  const filePath = queryStr(req, 'path');
  const scope = queryStr(req, 'scope');
  if (scope !== 'worktree' && scope !== 'staged') throw new Error(`不正な scope です: ${scope}`);
  const diffBuf = await git.getDiffBuffer(dir, filePath, scope === 'staged');
  const { header, hunks } = splitDiffHunks(diffBuf.toString('utf8'));
  // 楽観ロック用ハッシュ(不具合2/3の修正)は表示用の utf8 パースではなく、apply 時と
  // 同じ latin1(バイト保存)側のハンクから計算する。ハンク境界は utf8/latin1 どちらで
  // デコードしても一致するため(上のコメント参照)、同一インデックスで対応づけてよい。
  const { hunks: hunksLatin1 } = splitDiffHunks(diffBuf.toString('latin1'));
  const hunkHashes = hunksLatin1.map(hashHunk);
  res.json({ header, hunks, hunkCount: hunks.length, hunkHashes });
}));

app.post('/api/git/stage', asyncHandler(async (req, res) => {
  await git.stageFile(bodyDir(req), String(req.body.path));
  res.json({ ok: true });
}));

app.post('/api/git/unstage', asyncHandler(async (req, res) => {
  await git.unstageFile(bodyDir(req), String(req.body.path));
  res.json({ ok: true });
}));

app.post('/api/git/commit', asyncHandler(async (req, res) => {
  const message = String(req.body.message ?? '').trim();
  if (!message) throw new Error('コミットメッセージが必要です');
  res.json({ result: await git.commit(bodyDir(req), message, req.body.amend === true) });
}));

function bodyDir(req: express.Request): string {
  const dir = String(req.body.dir ?? '');
  if (!dir || !fs.existsSync(dir)) throw new Error(`ディレクトリーが存在しません: ${dir}`);
  // requireKnownDir 同様、git root に正規化する
  return git.resolveGitRoot(dir) ?? dir;
}

// 登録ディレクトリー自身を git 化する意味論のため正規化しない(bodyDir は使わない)
app.post('/api/git/init', asyncHandler(async (req, res) => {
  const dir = String(req.body.dir ?? '');
  if (!dir || !fs.existsSync(dir)) throw new Error(`ディレクトリーが存在しません: ${dir}`);
  await git.init(dir);
  res.json({ ok: true });
}));

app.post('/api/git/stage-all', asyncHandler(async (req, res) => {
  await git.stageAll(bodyDir(req));
  res.json({ ok: true });
}));

app.post('/api/git/unstage-all', asyncHandler(async (req, res) => {
  await git.unstageAll(bodyDir(req));
  res.json({ ok: true });
}));

app.post('/api/git/discard', asyncHandler(async (req, res) => {
  const dir = bodyDir(req);
  const filePath = String(req.body.path ?? '');
  if (!filePath) throw new Error('path が必要です');
  if (req.body.untracked === true) {
    // recursive: 未追跡ディレクトリー(埋め込みリポジトリーなど git が `dir/` の
    // 1 エントリーとして報告するもの)もフォルダーごと削除する。
    fs.rmSync(files.safeResolve(dir, filePath), { recursive: true, force: true });
  } else {
    await git.discardFile(dir, filePath);
  }
  res.json({ ok: true });
}));

// ハンク単位ステージ/アンステージ/破棄。差分は毎回サーバー側で再生成して検証する
// (クライアントが古いハンク一覧をもとに送ってくる競合を expectedHunkCount + 選択ハンクの
// header 一致で検出するため。ハンク数が同じまま並行編集で中身が別位置にずれるケースは
// hunkCount だけでは検出できず、クリックしたのと別のハンクに操作が当たる恐れがある
// — discard は不可逆なのでこれはデータ喪失になりうる。実 git で再現確認済み)。
// asyncHandler は 500 固定のため、差分不一致(409)を返せるようこのルートだけ自前で包む。
app.post('/api/git/apply-hunks', (req, res) => {
  applyHunks(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function applyHunks(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const filePath = String(req.body.path ?? '');
  if (!filePath) throw new Error('path が必要です');
  const scope = req.body.scope;
  if (scope !== 'stage' && scope !== 'unstage' && scope !== 'discard') {
    throw new Error(`不正な scope です: ${scope}`);
  }
  const selected = req.body.hunks;
  if (!Array.isArray(selected) || selected.length === 0 || !selected.every((n) => Number.isInteger(n))) {
    throw new Error('hunks は空でない number[] が必要です');
  }

  // stage/discard は worktree 差分(git diff)、unstage は staged 差分(git diff --cached)が
  // 権威データ。楽観ロック(hunkCount・ハッシュ照合・lines 検証)は
  // checkApplyHunksRequest(server/diffPatch.ts)に集約している(不具合2/3の修正 +
  // reviewer 指摘によりルートテストが書けない代わりに純関数として切り出し済み)。
  const diffBuf = await git.getDiffBuffer(dir, filePath, scope === 'unstage');
  const { header, hunks } = splitDiffHunks(diffBuf.toString('latin1'));

  const validation = checkApplyHunksRequest({
    selected,
    rawLines: req.body.lines,
    expectedHunkCount: req.body.expectedHunkCount,
    expectedHunkHashes: req.body.expectedHunkHashes,
    authoritativeHunks: hunks,
  });
  if (!validation.ok) {
    res.status(validation.status).json({ error: validation.error });
    return;
  }
  const { lineSelections } = validation;

  // scope='stage' は git apply --cached (前進適用)、'unstage'/'discard' は --reverse (逆適用)。
  // 行単位選択で未選択行をどちらに倒すか(context 化 or 削除)はこの方向で逆転する
  // (server/diffPatch.ts の ApplyDirection / transformHunkLines 参照)。
  const direction: ApplyDirection = scope === 'stage' ? 'forward' : 'reverse';
  const patch = buildPartialPatchLines(header, hunks, selected, lineSelections, direction);
  const patchBuf = Buffer.from(patch, 'latin1');
  const applyArgs =
    scope === 'stage' ? ['apply', '--cached', '-']
    : scope === 'unstage' ? ['apply', '--cached', '--reverse', '-']
    : ['apply', '--reverse', '-']; // discard: worktree の変更を打ち消す(index には触れない)
  await git.runGitInput(dir, applyArgs, patchBuf); // 失敗(非0終了)はそのまま catch -> 500
  res.json({ ok: true });
}

app.post('/api/git/undo-commit', asyncHandler(async (req, res) => {
  await git.undoLastCommit(bodyDir(req));
  res.json({ ok: true });
}));

app.post('/api/git/discard-all', asyncHandler(async (req, res) => {
  await git.discardAll(bodyDir(req), { includeUntracked: req.body.includeUntracked === true });
  res.json({ ok: true });
}));

// 履歴タブから任意コミットへの reset。mode はホワイトリスト外、hash は形式不一致でそれぞれ
// 400 を返す必要があるため asyncHandler (常に 500) ではなく自前で包む
// (POST /api/git/operation と同じパターン)。hash の形式検証 (`/^[0-9a-f]{4,40}$/i`) が
// 引数インジェクションに対する主防壁 (server/git.ts の resetToCommit 参照)。
const RESET_MODES: readonly git.ResetMode[] = ['soft', 'mixed', 'hard'];

app.post('/api/git/reset', (req, res) => {
  handleReset(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleReset(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const hash = String(req.body.hash ?? '');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) {
    res.status(400).json({ error: '不正なコミットハッシュです' });
    return;
  }
  const mode = String(req.body.mode ?? '');
  if (!RESET_MODES.includes(mode as git.ResetMode)) {
    res.status(400).json({ error: `不正な mode です: ${mode}` });
    return;
  }
  await git.resetToCommit(dir, hash, mode as git.ResetMode);
  res.json({ ok: true });
}

// 履歴タブから任意コミットの cherry-pick。hash の形式検証は POST /api/git/reset と同じ理由
// (引数インジェクション対策が主目的) で asyncHandler ではなく自前で包む。競合等の git 自身の
// エラーは通常どおり catch -> 500 {error} でよい (作業ツリーは cherry-pick 進行中の状態に
// 入るが、その検出/中止は GET /api/git/status の operation と POST /api/git/operation が担う)。
app.post('/api/git/cherry-pick', (req, res) => {
  handleCherryPick(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleCherryPick(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const hash = String(req.body.hash ?? '');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) {
    res.status(400).json({ error: '不正なコミットハッシュです' });
    return;
  }
  await git.cherryPick(dir, hash);
  res.json({ ok: true });
}

// 履歴タブから任意コミットの revert。cherry-pick と同一パターン (hash 形式検証のみ 400、
// 競合等の git 自身のエラー (マージコミットの -m 未指定含む) は catch -> 500 {error})。
app.post('/api/git/revert', (req, res) => {
  handleRevert(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleRevert(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const hash = String(req.body.hash ?? '');
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) {
    res.status(400).json({ error: '不正なコミットハッシュです' });
    return;
  }
  await git.revertCommit(dir, hash);
  res.json({ ok: true });
}

// ブランチサイドバーから現在のブランチを選択ブランチ (onto) の上に rebase。onto はハッシュと
// 異なり `/` や `.` を含み得るブランチ名のため hash 系のような固定書式検証はできず、先頭 `-`
// のみ 400 で拒否する (引数インジェクション対策の主防壁。server/git.ts の rebaseOnto 参照)。
// この理由で asyncHandler (常に 500) ではなく reset/cherry-pick/revert と同じ自前ラップにする。
// 競合等の git 自身のエラーは通常どおり catch -> 500 {error} でよい (作業ツリーは rebase
// 進行中の状態に入るが、その検出/中止は GET /api/git/status の operation と
// POST /api/git/operation が担う)。
app.post('/api/git/rebase', (req, res) => {
  handleRebase(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleRebase(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const onto = String(req.body.onto ?? '');
  if (!onto || onto.startsWith('-')) {
    res.status(400).json({ error: `不正な onto です: ${onto}` });
    return;
  }
  await git.rebaseOnto(dir, onto);
  res.json({ ok: true });
}

app.post('/api/git/fetch', asyncHandler(async (req, res) => {
  await git.fetchAll(bodyDir(req));
  res.json({ ok: true });
}));

app.post('/api/git/pull', asyncHandler(async (req, res) => {
  res.json({ result: await git.pull(bodyDir(req), { rebase: req.body.rebase === true }) });
}));

app.post('/api/git/push', asyncHandler(async (req, res) => {
  res.json({
    result: await git.push(bodyDir(req), {
      forceWithLease: req.body.forceWithLease === true,
    }),
  });
}));

app.post('/api/git/switch', asyncHandler(async (req, res) => {
  // track: リモート追跡ブランチ (例: origin/feature/x) から同名ローカルを作成して切り替え。
  // create (-c) とは異なる git switch フラグ (--track) を使うため分岐する。
  if (req.body.track === true) {
    await git.switchBranchTracking(bodyDir(req), String(req.body.branch));
  } else {
    await git.switchBranch(bodyDir(req), String(req.body.branch), req.body.create === true);
  }
  res.json({ ok: true });
}));

app.post('/api/git/branch-delete', asyncHandler(async (req, res) => {
  await git.deleteBranch(bodyDir(req), String(req.body.branch), req.body.force === true);
  res.json({ ok: true });
}));

// branch-delete (ローカル、git branch -d/-D、瞬時) とは基盤コマンドもリクエスト形状も
// 異なるネットワーク操作 (git push --delete) のため、フラグ拡張ではなく新ルートにする。
app.post('/api/git/branch-delete-remote', asyncHandler(async (req, res) => {
  await git.deleteRemoteBranch(bodyDir(req), String(req.body.remoteBranch));
  res.json({ ok: true });
}));

app.post('/api/git/branch-rename', asyncHandler(async (req, res) => {
  await git.renameBranch(bodyDir(req), String(req.body.oldName), String(req.body.newName));
  res.json({ ok: true });
}));

// branch/remoteBranch はどちらも git のブランチ名なので、区別せず同じ検証を通す
// (git は仕様上 ':' / 空白 / '..' を含むブランチ名を作れないため、branch 側にも
// remoteBranch 相当の厳しめのチェックを適用しても正当な値を弾かない)。
// typeof チェックを最初に置くのは、配列 body (`["a","b"]`) が `String(x)` で
// `"a,b"` に化けて素通りする既知の穴 (pj-git-route スキル参照) を塞ぐため。
export function checkBranchRefParam(
  v: unknown,
  label: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof v !== 'string') {
    return { ok: false, error: `${label} は文字列である必要があります` };
  }
  const trimmed = v.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} が必要です` };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: `不正な${label}です: ${trimmed}` };
  }
  if (trimmed.includes(':') || /\s/.test(trimmed) || trimmed.includes('..')) {
    return { ok: false, error: `不正な${label}です: ${trimmed}` };
  }
  return { ok: true, value: trimmed };
}

// F2: upstream からフェッチして早送り。branch はクライアントの自由入力を
// listBranches(dir) の結果と厳密一致させてから BranchInfo を git.ts に渡す
// (ブランチ名を直接 git コマンドへ渡さない)。checkBranchRefParam が 400 を
// 返し得るため asyncHandler (常に 500) ではなく自前ラップにする。
app.post('/api/git/branch-fetch-ff', (req, res) => {
  handleBranchFetchFf(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleBranchFetchFf(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const branchCheck = checkBranchRefParam(req.body.branch, 'branch');
  if (!branchCheck.ok) {
    res.status(400).json({ error: branchCheck.error });
    return;
  }
  const branch = branchCheck.value;

  // b.current はこの操作が走る dir (選択中の worktree) ではなく repo.path (メイン
  // worktree) で評価された値のことがあるため、isCurrent の判定には使わない
  // (取り違えるとリンク worktree で作業中のブランチが黙って別ブランチへ早送りされる、
  // 実測で再現済みの P0)。
  const branches = await git.listBranches(dir);
  const found = branches.find((b) => !b.remote && b.name === branch);
  if (!found) {
    res.status(400).json({ error: `ブランチが見つかりません: ${branch}` });
    return;
  }
  if (!found.upstreamRemote || !found.upstreamRemoteRef || found.upstreamGone || found.upstreamRemote === '.') {
    res.status(400).json({ error: `upstream が設定されていません: ${branch}` });
    return;
  }

  const isCurrent = (await git.currentBranchOf(dir)) === branch;
  const result = await git.ffFromUpstream(dir, found, isCurrent);
  res.json({ result });
}

// F3: ローカルブランチをローカル名と異なる名前で push。remote はリクエストボディで
// 受け取らない (`git fetch "--upload-pack=echo pwned" <remote> <refspec>` は echo を
// 実際に実行する実測があるため、remote は git 由来の値 (listBranches/listRemotes の
// 出力) しか使わない設計にする)。
app.post('/api/git/branch-push', (req, res) => {
  handleBranchPush(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleBranchPush(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const branchCheck = checkBranchRefParam(req.body.branch, 'branch');
  if (!branchCheck.ok) {
    res.status(400).json({ error: branchCheck.error });
    return;
  }
  const remoteBranchCheck = checkBranchRefParam(req.body.remoteBranch, 'remoteBranch');
  if (!remoteBranchCheck.ok) {
    res.status(400).json({ error: remoteBranchCheck.error });
    return;
  }
  const branch = branchCheck.value;
  const remoteBranch = remoteBranchCheck.value;

  const branches = await git.listBranches(dir);
  const found = branches.find((b) => !b.remote && b.name === branch);
  if (!found) {
    res.status(400).json({ error: `ブランチが見つかりません: ${branch}` });
    return;
  }

  const remotes = await git.listRemotes(dir);
  let remote: string;
  if (found.upstreamRemote && found.upstreamRemote !== '.') {
    remote = found.upstreamRemote;
  } else if (remotes.some((r) => r.name === 'origin')) {
    remote = 'origin';
  } else {
    res.status(400).json({ error: 'プッシュ先のリモートがありません' });
    return;
  }
  // 決まったリモート名が実在することを最終確認 (listRemotes(dir) に無ければ 400)。
  if (!remotes.some((r) => r.name === remote)) {
    res.status(400).json({ error: `リモートが見つかりません: ${remote}` });
    return;
  }

  const result = await git.pushBranchToName(dir, branch, remote, remoteBranch, { setUpstream: true });
  res.json({ result });
}

app.get('/api/git/remotes', asyncHandler(async (req, res) => {
  const dir = requireKnownDir(req);
  res.json(await git.listRemotes(dir));
}));

app.post('/api/git/remote-add', asyncHandler(async (req, res) => {
  await git.addRemote(bodyDir(req), String(req.body.name ?? ''), String(req.body.url ?? ''));
  res.json({ ok: true });
}));

app.post('/api/git/remote-remove', asyncHandler(async (req, res) => {
  await git.removeRemote(bodyDir(req), String(req.body.name ?? ''));
  res.json({ ok: true });
}));

app.post('/api/git/remote-set-url', asyncHandler(async (req, res) => {
  await git.setRemoteUrl(bodyDir(req), String(req.body.name ?? ''), String(req.body.url ?? ''));
  res.json({ ok: true });
}));

// branch の空/先頭 `-` ガードは reviewer 指摘 (5.R) による予防的追加 — 現行 git では単独オプション
// は引数不足エラー、strategy 系は値自体が検証されるため実害は実証されていないが、Phase 5 で
// 新設した reset/cherry-pick/revert/rebase の 4 ルートと型を揃える (多層防御・一貫性)。
// この理由で asyncHandler (常に 500) ではなく同型の自前ラップにする。マージ本体・成功パスは
// 無変更。
app.post('/api/git/merge', (req, res) => {
  handleMerge(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleMerge(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const branch = String(req.body.branch ?? '');
  if (!branch || branch.startsWith('-')) {
    res.status(400).json({ error: `不正な branch です: ${branch}` });
    return;
  }
  const { noFf, ffOnly, message } = req.body ?? {};
  res.json({
    result: await git.merge(dir, branch, {
      noFf: !!noFf,
      ffOnly: !!ffOnly,
      message: typeof message === 'string' && message ? message : undefined,
    }),
  });
}

app.post('/api/git/merge-abort', asyncHandler(async (req, res) => {
  await git.mergeAbort(bodyDir(req));
  res.json({ ok: true });
}));

// 進行中操作 (merge/rebase/cherry-pick/revert) の continue/abort/skip。kind/action は
// ホワイトリスト外を弾いて 400 を返す必要があるため、asyncHandler(常に 500)は使わず
// POST /api/git/apply-hunks と同様に自前で包む。
const OPERATION_KINDS: readonly git.GitOperation[] = ['merge', 'rebase', 'cherry-pick', 'revert'];
const OPERATION_ACTIONS: readonly git.GitOperationAction[] = ['continue', 'abort', 'skip'];

app.post('/api/git/operation', (req, res) => {
  handleOperationAction(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleOperationAction(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const kind = String(req.body.kind ?? '');
  const action = String(req.body.action ?? '');
  if (!OPERATION_KINDS.includes(kind as git.GitOperation)) {
    res.status(400).json({ error: `不正な kind です: ${kind}` });
    return;
  }
  if (!OPERATION_ACTIONS.includes(action as git.GitOperationAction)) {
    res.status(400).json({ error: `不正な action です: ${action}` });
    return;
  }
  if (action === 'skip' && kind === 'merge') {
    res.status(400).json({ error: 'merge に --skip は存在しません' });
    return;
  }
  await git.operationAction(dir, kind as git.GitOperation, action as git.GitOperationAction);
  res.json({ ok: true });
}

// 競合ファイルの ours/theirs 採用。side は operation 同様ホワイトリスト外を 400 で弾く必要が
// あるため asyncHandler は使わず自前で包む。
const CONFLICT_SIDES: readonly git.ConflictSide[] = ['ours', 'theirs'];

app.post('/api/git/resolve-side', (req, res) => {
  handleResolveSide(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleResolveSide(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const filePath = String(req.body.path ?? '');
  if (!filePath) throw new Error('path が必要です');
  const side = String(req.body.side ?? '');
  if (!CONFLICT_SIDES.includes(side as git.ConflictSide)) {
    res.status(400).json({ error: `不正な side です: ${side}` });
    return;
  }
  await git.resolveConflictSide(dir, filePath, side as git.ConflictSide);
  res.json({ ok: true });
}

app.get('/api/git/stash', asyncHandler(async (req, res) => {
  res.json(await git.stashList(requireKnownDir(req)));
}));

app.post('/api/git/stash', asyncHandler(async (req, res) => {
  await git.stashPush(
    bodyDir(req),
    typeof req.body.message === 'string' && req.body.message ? req.body.message : undefined,
    req.body.includeUntracked !== false,
  );
  res.json({ ok: true });
}));

app.post('/api/git/stash-apply', asyncHandler(async (req, res) => {
  await git.stashApply(bodyDir(req), String(req.body.ref), req.body.pop === true);
  res.json({ ok: true });
}));

app.post('/api/git/stash-drop', asyncHandler(async (req, res) => {
  await git.stashDrop(bodyDir(req), String(req.body.ref));
  res.json({ ok: true });
}));

// ref (`stash@{N}`) はクライアントからの自由入力なので、固定書式のホワイトリスト正規表現
// (コミットハッシュの hash 系ルートと同じ考え方) に不一致なら 400 を返す必要があり、
// asyncHandler (常に 500) ではなく reset/cherry-pick/revert/rebase/merge/tag-* と同じ自前
// ラップにする。既存の stash-apply/stash-drop は同じ正規表現を git.ts 側 (stashApply/
// stashDrop 内) で検証しており、無効な ref は (自前ラップではなく asyncHandler 経由のため)
// 400 ではなく 500 になる — この既存の非対称はここでは変更しない (6.R への報告事項)。
app.get('/api/git/stash-show', (req, res) => {
  handleStashShow(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleStashShow(req: express.Request, res: express.Response): Promise<void> {
  const dir = requireKnownDir(req);
  const ref = typeof req.query.ref === 'string' ? req.query.ref : '';
  if (!/^stash@\{\d+\}$/.test(ref)) {
    res.status(400).json({ error: `不正な stash 参照です: ${ref}` });
    return;
  }
  res.json({ text: await git.stashShow(dir, ref) });
}

app.get('/api/git/tags', asyncHandler(async (req, res) => {
  res.json(await git.listTags(requireKnownDir(req)));
}));

// タグ名は PromptDialog からの自由入力 (create) または既存タグ一覧由来 (delete/push/
// delete-remote) だが、後者もリクエスト形状としては自由な body なので同一に検証する。
// 空/先頭 `-` (危険オプションは全て先頭 `-`) を弾くのが主防壁 — reset/cherry-pick/revert/
// rebase/merge と同じ理由で asyncHandler (常に 500) ではなく自前ラップにする。
// `typeof !== 'string'` を先に見るのは、配列 body (例: `["a","b"]`) が `String(...)` 経由で
// "a,b" のような一見有効な文字列に化けて素通りするのを防ぐため (敵対的入力テストで実測)。
function invalidTagName(name: unknown): boolean {
  return typeof name !== 'string' || !name || name.startsWith('-');
}

app.post('/api/git/tag-create', (req, res) => {
  handleTagCreate(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleTagCreate(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const name = req.body.name;
  if (invalidTagName(name)) {
    res.status(400).json({ error: `不正なタグ名です: ${JSON.stringify(name)}` });
    return;
  }
  const message = req.body.message;
  await git.createTag(dir, name, typeof message === 'string' && message ? message : undefined);
  res.json({ ok: true });
}

app.post('/api/git/tag-delete', (req, res) => {
  handleTagDelete(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleTagDelete(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const name = req.body.name;
  if (invalidTagName(name)) {
    res.status(400).json({ error: `不正なタグ名です: ${JSON.stringify(name)}` });
    return;
  }
  await git.deleteTag(dir, name);
  res.json({ ok: true });
}

app.post('/api/git/tag-push', (req, res) => {
  handleTagPush(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleTagPush(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const name = req.body.name;
  if (invalidTagName(name)) {
    res.status(400).json({ error: `不正なタグ名です: ${JSON.stringify(name)}` });
    return;
  }
  await git.pushTag(dir, name);
  res.json({ ok: true });
}

// branch-delete-remote と同じパターン: `--delete` はコード側固定値でユーザー入力が
// 入り込む余地はなく、name (自由入力) の検証のみが防壁。
app.post('/api/git/tag-delete-remote', (req, res) => {
  handleTagDeleteRemote(req, res).catch((err: unknown) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
});

async function handleTagDeleteRemote(req: express.Request, res: express.Response): Promise<void> {
  const dir = bodyDir(req);
  const name = req.body.name;
  if (invalidTagName(name)) {
    res.status(400).json({ error: `不正なタグ名です: ${JSON.stringify(name)}` });
    return;
  }
  await git.deleteRemoteTag(dir, name);
  res.json({ ok: true });
}

// ---- file system -----------------------------------------------------------

app.get('/api/fs/tree', asyncHandler(async (req, res) => {
  const root = queryStr(req, 'root');
  const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
  res.json(files.listDir(root, dir));
}));

app.get('/api/fs/file', asyncHandler(async (req, res) => {
  const encoding = typeof req.query.encoding === 'string' && req.query.encoding ? req.query.encoding : undefined;
  res.json(files.readFileContent(queryStr(req, 'root'), queryStr(req, 'path'), encoding));
}));

app.get('/api/fs/editorconfig', asyncHandler(async (req, res) => {
  res.json(files.editorConfigFor(queryStr(req, 'root'), queryStr(req, 'path')));
}));

// Markdown プレビューのローカル画像配信。asyncHandler は常に 500 になるため使わず、
// 400/404/413/415 を出し分ける自前ラップにする(pj-git-route の定石)。
app.get('/api/fs/raw', (req, res) => {
  // typeof を先に見る: 配列 body/query (?root=a&root=b) が string[] に化けて後段を壊すのを防ぐ。
  const root = req.query.root;
  const rel = req.query.path;
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: 'root と path が必要です' });
    return;
  }
  const result = files.resolveRawFile(root, rel);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  // send パッケージは Content-Type/Cache-Control が既に設定済みなら上書きしない
  // (node_modules/send/index.js の type()/cacheControl 分岐で res.getHeader を確認済み)。
  res.setHeader('Content-Type', result.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-cache');
  if (result.mime === 'image/svg+xml') {
    // URL を直接開かれた場合に SVG 内スクリプトが動くのを防ぐ。
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  }
  res.sendFile(result.abs, (err: unknown) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: 'ファイルが見つかりません' });
    }
  });
});

app.put('/api/fs/file', asyncHandler(async (req, res) => {
  const { root, path: rel, content, encoding, bom } = req.body as {
    root: string;
    path: string;
    content: string;
    encoding?: string;
    bom?: boolean;
  };
  if (typeof content !== 'string') throw new Error('content が必要です');
  files.writeFileContent(root, rel, content, typeof encoding === 'string' ? encoding : undefined, bom === true);
  res.json({ ok: true });
}));

app.post('/api/fs/file', asyncHandler(async (req, res) => {
  const { root, path: rel } = req.body as { root: string; path: string };
  if (!rel) throw new Error('path が必要です');
  files.createFile(root, rel);
  res.json({ ok: true });
}));

app.post('/api/fs/dir', asyncHandler(async (req, res) => {
  const { root, path: rel } = req.body as { root: string; path: string };
  if (!rel) throw new Error('path が必要です');
  files.createDir(root, rel);
  res.json({ ok: true });
}));

// typeof を先に見る: 配列 body (root: ['a','b'] 等) が後段の path 解決を壊すのを防ぐ
// (/api/fs/raw と同じ防壁)。newName の中身の検証は files.invalidEntryName が担う。
app.post('/api/fs/rename', asyncHandler(async (req, res) => {
  const { root, path: rel, newName } = req.body as { root: string; path: string; newName: string };
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: 'root と path が必要です' });
    return;
  }
  if (typeof newName !== 'string') {
    res.status(400).json({ error: 'newName が必要です' });
    return;
  }
  res.json({ path: files.renameEntry(root, rel, newName) });
}));

app.post('/api/fs/delete', asyncHandler(async (req, res) => {
  const { root, path: rel } = req.body as { root: string; path: string };
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: 'root と path が必要です' });
    return;
  }
  files.deleteEntry(root, rel);
  res.json({ ok: true });
}));

app.post('/api/fs/copy', asyncHandler(async (req, res) => {
  const { root, path: rel } = req.body as { root: string; path: string };
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: 'root と path が必要です' });
    return;
  }
  res.json({ path: await files.copyEntry(root, rel) });
}));

// ワークツリーをネイティブのエディター (既定は VS Code) で開く。
// 設定もキーバインドも拡張機能も本物のプロファイルのまま使えるので、
// ブラウザー埋め込みでは越えられない壁 (キーバインドの横取り・設定が別世界) が無い。
app.get('/api/editor/status', (_req, res) => {
  const target = resolveEditor();
  res.json({ available: target !== null, exe: target?.exe ?? null });
});

// 任意のパスを開ける口にしない: 登録済みリポジトリー配下 (= その worktree) に限る。
app.post('/api/editor/open', asyncHandler(async (req, res) => {
  const dir = (req.body as { dir?: unknown }).dir;
  if (typeof dir !== 'string' || !dir) throw new Error('dir が必要です');
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error('ディレクトリーが存在しません');
  }
  const repos = config.loadConfig().repos;
  const inside = repos.some((r) => {
    const root = path.resolve(r.path);
    // 大文字小文字は Windows で揺れるため正規化して比較する
    const a = process.platform === 'win32' ? abs.toLowerCase() : abs;
    const b = process.platform === 'win32' ? root.toLowerCase() : root;
    return a === b || a.startsWith(b + path.sep);
  });
  // worktree はリポジトリー外に置けるので、登録リポジトリーの worktree 一覧も見る
  let allowed = inside;
  if (!allowed) {
    for (const r of repos) {
      const list = await git.listWorktrees(r.path).catch(() => []);
      if (list.some((w) => path.resolve(w.path) === abs)) {
        allowed = true;
        break;
      }
    }
  }
  if (!allowed) throw new Error('登録済みのリポジトリー / worktree ではありません');
  launchEditor(abs);
  res.json({ ok: true });
}));

// OS のファイルマネージャーで対象を選択状態で開く。abs は safeResolve 済みで root 配下に
// 限定され、shell を介さない spawn なのでインジェクションの余地はない。explorer.exe は
// 成功時も終了コード 1 を返すため exit code は見ない(fire-and-forget)。
app.post('/api/fs/reveal', (req, res) => {
  const root = req.body?.root;
  const rel = req.body?.path;
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) {
    res.status(400).json({ error: 'root と path が必要です' });
    return;
  }
  const result = files.resolveRevealTarget(root, rel);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  const opts = { detached: true, stdio: 'ignore' as const, env: childEnv() };
  const child =
    process.platform === 'win32'
      ? spawn('explorer.exe', ['/select,' + result.abs], opts)
      : process.platform === 'darwin'
        ? spawn('open', ['-R', result.abs], opts)
        : spawn('xdg-open', [path.dirname(result.abs)], opts);
  child.on('error', () => {}); // ENOENT 等でサーバーを巻き込まない
  child.unref();
  res.json({ ok: true });
});

app.get('/api/fs/git-status', asyncHandler(async (req, res) => {
  const root = queryStr(req, 'root');
  const gitRoot = git.resolveGitRoot(root);
  if (!gitRoot) { res.json([]); return; } // none → 全て白(従来挙動)
  try {
    const entries = await git.getTreeStatus(gitRoot);
    if (gitRoot === root) { res.json(entries); return; }
    // subdir: repo 全体分から登録ディレクトリー配下だけを切り出し、パスを subdir 相対にする
    const prefix = path.relative(gitRoot, root).replace(/\\/g, '/') + '/';
    res.json(entries.flatMap((e) =>
      e.path.startsWith(prefix) ? [{ ...e, path: e.path.slice(prefix.length) }] : []));
  } catch {
    res.json([]); // non-git directory etc. → empty (everything renders white)
  }
}));

// ---- code search -------------------------------------------------------------

app.get('/api/search/files', asyncHandler(async (req, res) => {
  const root = queryStr(req, 'root');
  if (!fs.existsSync(root)) throw new Error(`ディレクトリーが存在しません: ${root}`);
  const files = git.resolveGitRoot(root)
    ? await git.listFiles(root)      // root/subdir: ls-files は cwd 相対・cwd 配下のみ
    : await search.listFilesRg(root); // none のみ rg フォールバック
  res.json({ files });
}));

app.get('/api/search/text', asyncHandler(async (req, res) => {
  const root = queryStr(req, 'root');
  if (!fs.existsSync(root)) throw new Error(`ディレクトリーが存在しません: ${root}`);
  const q = queryStr(req, 'q');
  const running = search.searchText(root, q, {
    regex: req.query.regex === '1',
    caseSensitive: req.query.case === '1',
    maxResults: Math.min(Number(req.query.max) || 500, 2000),
  });
  // クライアントが AbortController で接続を切ったら rg を止める(連打対策)
  res.on('close', () => {
    if (!res.writableEnded) running.cancel();
  });
  res.json(await running.promise);
}));

// ---- terminals ---------------------------------------------------------------

// Claude のプラン使用量 (5 時間枠 / 週枠 / モデル別枠)。取得不可 (API キー運用・
// Bedrock/Vertex・SDK 未対応・CLI 起動失敗) は 500 ではなく available:false で返す —
// 使用量はあくまで補助表示で、失敗が UI のエラーになるべきものではない。
app.get('/api/usage', asyncHandler(async (_req, res) => {
  res.json(await getUsage());
}));

app.get('/api/terminals', asyncHandler(async (req, res) => {
  const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
  // PTY と chat (SDK) の両セッションを返す。kind フィールドで判別する
  res.json([...ptyManager.list(cwd), ...agentManager.list(cwd)]);
}));

// ---- 以前のセッション (Claude Code が残している会話の記録) ---------------------
//
// CLI (ターミナルの claude) も Agent (SDK) も VS Code 拡張も同じ場所へ会話を残すので、
// どこで始めた会話でも一覧に出て、どちらの形でも続きを開ける (sessionHistory.ts)。

/** 会話を開いているタブ (ターミナルの Claude か Agent)。無ければ null。 */
function conversationOwner(sessionId: string): SessionInfo | null {
  return ptyManager.findByClaudeSession(sessionId) ?? agentManager.findBySdkSession(sessionId);
}

/**
 * 続きを開く要求を確かめる: ID の形 (400)、別のタブが開いていないか (409)、その worktree の
 * 記録にあるか (404)。通らなければ応答を書いて null を返す。
 */
async function admitResume(res: express.Response, cwd: string, value: unknown): Promise<HistoryEntry | null> {
  const check = checkResumeRequest(value, conversationOwner);
  if (!check.ok) {
    res.status(check.status).json({ error: check.error });
    return null;
  }
  const entry = await findHistoryEntry(cwd, check.sessionId);
  if (!entry) {
    res.status(404).json({ error: 'この worktree には、その会話の記録がありません' });
    return null;
  }
  return entry;
}

app.get('/api/sessions/history', asyncHandler(async (req, res) => {
  const dir = queryStr(req, 'dir');
  // 登録済みの repo / worktree の配下だけ (任意のディレクトリーの会話の一覧を見せない)
  if (!fs.existsSync(dir) || !isKnownRoot(dir)) throw new Error(`登録されていないディレクトリーです: ${dir}`);
  const entries = await listHistory(dir);
  res.json(
    entries.map((entry) => {
      const owner = conversationOwner(entry.sessionId);
      return { ...entry, open: owner ? { id: owner.id, kind: owner.kind } : null };
    }),
  );
}));

app.post('/api/terminals', asyncHandler(async (req, res) => {
  const cwd = String(req.body.cwd ?? '');
  if (!fs.existsSync(cwd)) throw new Error(`ディレクトリーが存在しません: ${cwd}`);
  const run = typeof req.body.run === 'string' && req.body.run ? req.body.run : undefined;
  // resume: Claude を、以前の会話の続きとして起動する (`claude --resume <id>`)
  if (req.body.resume !== undefined) {
    if (run !== 'claude') {
      res.status(400).json({ error: 'resume は run が claude のときだけ指定できます' });
      return;
    }
    const entry = await admitResume(res, cwd, req.body.resume);
    if (!entry) return;
    res.json(ptyManager.create(cwd, run, entry.sessionId));
    return;
  }
  res.json(ptyManager.create(cwd, run));
}));

app.post('/api/terminals/:id/kill', asyncHandler(async (req, res) => {
  res.json({ ok: ptyManager.kill(pathParam(req, 'id')) || agentManager.kill(pathParam(req, 'id')) });
}));

// CLI (`mori send`): 待機中の Claude と素のシェルに 1 行送る。実行中・確認待ちなら 409
app.post('/api/terminals/:id/send', (req, res) => {
  const id = pathParam(req, 'id');
  const text = typeof req.body?.text === 'string' ? req.body.text : '';
  if (!text) {
    res.status(400).json({ error: '送る文字列が空です' });
    return;
  }
  const session = ptyManager.info(id) ?? agentManager.list().find((s) => s.id === id);
  if (!session) {
    res.status(404).json({ error: 'セッションが見つかりません' });
    return;
  }
  if (!(session.kind === 'pty' ? ptyManager.send(id, text) : agentManager.promptById(id, text))) {
    res.status(409).json({ error: `セッションが ${session.status} のため送れません` });
    return;
  }
  res.json({ ok: true });
});

// CLI (`mori read`): 画面の末尾 lines 行 (既定は見えている画面) をプレーンテキストで返す
app.get('/api/terminals/:id/screen', (req, res) => {
  const lines = Number(req.query.lines);
  const found = ptyManager.screenText(pathParam(req, 'id'), Number.isInteger(lines) && lines > 0 ? lines : undefined, (text) => res.json({ text }));
  if (!found) res.status(404).json({ error: 'ターミナルが見つかりません' });
});

// chat (Agent SDK) セッションの作成 / 再開。一覧・kill は /api/terminals に相乗りする
app.post('/api/agents', asyncHandler(async (req, res) => {
  const resume = typeof req.body.resume === 'string' && req.body.resume ? req.body.resume : undefined;
  if (resume) {
    const session = agentManager.resume(resume);
    if (!session) throw new Error('再開できるセッションが見つかりません');
    res.json(session);
    return;
  }
  const cwd = String(req.body.cwd ?? '');
  if (!fs.existsSync(cwd)) throw new Error(`ディレクトリーが存在しません: ${cwd}`);
  // session: Claude Code 側の会話 (CLI や VS Code 拡張で始めたものを含む) の続きを Agent で開く
  if (req.body.session !== undefined) {
    const entry = await admitResume(res, cwd, req.body.session);
    if (!entry) return;
    const events = await loadHistoryEvents(cwd, entry.sessionId);
    // 記録を読んでいる間に、別の要求が同じ会話を開いたかもしれない。作る直前にもう一度見る
    const owner = conversationOwner(entry.sessionId);
    if (owner) {
      res.status(409).json({ error: `この会話は別のタブで開いています: ${owner.title}` });
      return;
    }
    res.json(agentManager.resumeConversation(cwd, entry.sessionId, { title: entry.title || 'Claude Agent', events }));
    return;
  }
  res.json(agentManager.create(cwd));
}));

// タイムラインカードからの許可要求 / AskUserQuestion への回答 (/ws/agent の 'permission' と同じ経路)。
// 既に答えられた・セッションが消えた要求は 404 (カード側はそれで消えるだけ)
app.post('/api/agents/permission', asyncHandler(async (req, res) => {
  const { session, requestId, decision, mode, message } = req.body as Record<string, unknown>;
  if (typeof session !== 'string' || typeof requestId !== 'string' || (decision !== 'allow' && decision !== 'always' && decision !== 'deny')) {
    res.status(400).json({ error: '不正なリクエストです' });
    return;
  }
  // mode はプラン承認 (ExitPlanMode) 専用: 承認後に編集を自動承認 / 自動モードへ (/ws/agent の 'permission' と同じ)。
  // message は拒否時にモデルへ返す文 (プランへの追加指示)。信頼できない入力なので長さを切る
  const postMode = mode === 'acceptEdits' || mode === 'auto' ? mode : undefined;
  const denyMessage = typeof message === 'string' && message.trim() ? message.trim().slice(0, 4000) : undefined;
  const answers = validAnswers(req.body.answers);
  // chat (SDK) の要求でなければ、CLI (PTY) の保留中の hook (下の /api/agent-decisions)
  const ok =
    agentManager.resolveById(session, requestId, decision, answers, postMode, denyMessage) ||
    ptyManager.resolveDecision(session, requestId, decision, answers, postMode, denyMessage);
  if (!ok) {
    res.status(404).json({ error: 'この要求は既に処理済みです' });
    return;
  }
  res.json({ ok: true });
}));

app.get('/api/agents/resumable', asyncHandler(async (req, res) => {
  res.json(agentManager.resumable(typeof req.query.cwd === 'string' ? req.query.cwd : undefined));
}));

app.post('/api/agents/resumable/:id/discard', asyncHandler(async (req, res) => {
  res.json({ ok: agentManager.discardRecord(pathParam(req, 'id')) });
}));

// Claude Code の hooks (HTTP hook) からのイベント通知。既定の 127.0.0.1 バインド
// ではローカルプロセスのみ到達できる (MORI_HOST で公開した場合は LAN からも
// 届くが、未知のターミナル id は黙って無視するため実害は誤ステータス表示まで)。
// 未知 id の無視はセッション終了とフック POST のレースで普通に起きるための仕様。
//
// **必ず 200 + JSON を返す**。Claude Code は hook のレスポンスが JSON でないと
// エラー扱いにするため、未知 id でもエラーにしてはいけない (エージェントを
// 止めてしまう)。ボディは生の hook ペイロードで、セッション id はヘッダーで来る。
app.post('/api/agent-events', asyncHandler(async (req, res) => {
  const header = req.get('X-Deck-Term');
  const body = (req.body ?? {}) as Record<string, unknown>;
  // 旧 deck-hook.mjs 形式 (body.term) も当面受ける。設定 JSON はデッキ起動時に
  // 上書きされるが、更新前に起動していた claude プロセスが残ることがある。
  const term = header || (typeof body.term === 'string' ? body.term : '');
  const hookName = body.hook_event_name;
  metrics.count('hook.event', 1, {
    hook: typeof hookName === 'string' && (HOOK_EVENTS as readonly string[]).includes(hookName) ? hookName : 'Notification',
  });
  const applied = term ? ptyManager.applyHookEvent(term, body) : false;
  if (!applied) metrics.count('hook.unknownTerm');
  // タイムライン: Mori 管理下のセッションの指示と本文を拾う (server/timeline/capture.ts)。
  // タイムラインの都合で hook を失敗させない
  if (applied) {
    try {
      ptyCapture.onHook(term, body);
      ptyChat.onHook(term, body);
    } catch (err) {
      console.warn('[mori] timeline capture failed:', err);
    }
  }
  res.json({});
}));

// CLI (PTY) の AskUserQuestion / ExitPlanMode をタイムラインカードから答えるための受け口。
// PermissionRequest hook を**応答せずに保留**し、/api/agents/permission の回答で決着させる
// (server/ptyDecisions.ts)。保留中も端末のダイアログは出ているので、端末で答えてもよい。
// 対象外・未知の term は即座に空で返す (= 端末のダイアログだけになる)。
app.post('/api/agent-decisions', (req, res) => {
  const cancel = ptyManager.holdDecision(req.get('X-Deck-Term') ?? '', (req.body ?? {}) as Record<string, unknown>, (body) => res.json(body));
  if (!cancel) {
    res.json({});
    return;
  }
  // 端末側で Esc すると Claude が接続を切る。応答済みなら何もしない
  res.on('close', cancel);
});

// ---- timeline (タイムライン) ------------------------------------------------------------

app.get('/api/timeline/reports', (req, res) => {
  const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
  const limit = Number(req.query.limit);
  res.json(timelineStore.list({ cwd, limit: Number.isFinite(limit) ? limit : undefined }));
});

// タイムラインカードからの「次の指示」。その worktree の idle セッション (session 指定があればそれ) に
// 送り、生きたセッションが無ければ chat (SDK) を起こして送る。生きているが全部実行中なら 409
// (キューは持たない)。送った指示は、受けたセッション側の収集がタイムラインに載せる。
app.post('/api/timeline/instruct', asyncHandler(async (req, res) => {
  const cwd = String(req.body.cwd ?? '');
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) {
    res.status(400).json({ error: '指示が空です' });
    return;
  }
  if (!fs.existsSync(cwd)) throw new Error(`ディレクトリーが存在しません: ${cwd}`);
  const alive = [...ptyManager.list(cwd), ...agentManager.list(cwd)];
  const wanted = typeof req.body.session === 'string' && req.body.session ? req.body.session : null;
  const target = wanted ? alive.find((s) => s.id === wanted) : pickTarget(alive);
  if (wanted && !target) {
    res.status(404).json({ error: 'セッションが見つかりません' });
    return;
  }
  if (target) {
    const sent = target.kind === 'pty' ? ptyManager.prompt(target.id, text) : agentManager.promptById(target.id, text);
    if (!sent) {
      res.status(409).json({ error: 'セッションが実行中のため送れません' });
      return;
    }
    res.json({ session: target, created: false });
    return;
  }
  if (alive.length > 0) {
    res.status(409).json({ error: 'セッションが実行中のため送れません' });
    return;
  }
  const session = agentManager.create(cwd);
  agentManager.promptById(session.id, text);
  res.json({ session, created: true });
}));

// hook のリクエストが本文の時点で壊れていても (JSON 不正・サイズ超過)、エージェント側には
// 正常なレスポンスを返す。ここでエラーを返すと、deck の都合で Claude Code の hook が
// 失敗扱いになる。ステータス表示が 1 イベント欠けるだけで済ませる。
// パス限定のエラーハンドラーなので、他のルートは従来どおり共通ハンドラーへ流れる。
app.use(['/api/agent-events', '/api/agent-decisions'], ((
  err: unknown,
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (res.headersSent) return next(err);
  console.warn('[mori] agent-events の本文を解釈できませんでした:', err);
  res.json({});
}) as express.ErrorRequestHandler);

// ---- vnc ---------------------------------------------------------------------

// 接続前プリフライト。プローブ対象は設定済みターゲット固定で、パラメーターは
// 一切受けない (受けると任意 host:port の到達性を調べるポートスキャン器になる)。
app.get('/api/vnc/status', asyncHandler(async (_req, res) => {
  const target = getVncTarget();
  const { reachable } = await probeVncTarget();
  res.json({ host: target.host, port: target.port, reachable });
}));

// ---- lsp ---------------------------------------------------------------------

// 内蔵 TS を落とすかどうかはクライアントの起動時に 1 回だけ決まる (Monaco の制約)。設定の読み出しのみ。
// サーバーごとの mode を返す: { typescript: 'builtin'|'lsp', csharp: 'lsp'|'off' }
app.get('/api/lsp/mode', (_req, res) => {
  const cfg = lspConfig();
  res.json({ typescript: cfg.typescript.mode, csharp: cfg.csharp.mode });
});

// ステータスバーの切替。{ server?: 'typescript'|'csharp', mode } — 値域はサーバーごと (MODES_BY_SERVER)。
app.put('/api/lsp/mode', (req, res) => {
  const body: unknown = req.body;
  const obj = body !== null && typeof body === 'object' ? (body as { server?: unknown; mode?: unknown }) : {};
  const server = obj.server ?? 'typescript';
  if (!isServerId(server)) {
    res.status(400).json({ error: "server は 'typescript' か 'csharp' を指定してください" });
    return;
  }
  const modes = MODES_BY_SERVER[server];
  const mode = obj.mode;
  if (typeof mode !== 'string' || !(modes as readonly string[]).includes(mode)) {
    res.status(400).json({ error: `mode は ${modes.map((m) => `'${m}'`).join(' か ')} を指定してください` });
    return;
  }
  const cfg = config.loadConfig();
  const prev = typeof cfg.lsp === 'object' && cfg.lsp !== null && !Array.isArray(cfg.lsp) ? (cfg.lsp as Record<string, unknown>) : {};
  config.saveConfig({ ...cfg, lsp: { ...prev, [server]: { ...lspConfig()[server], mode } } });
  res.json({ server, mode });
});

// ---- debug -------------------------------------------------------------------

// デバッグビューの起動設定ピッカー: root の .vscode/launch.json (node 系のみ) と内蔵既定の可否。
// root は /ws/debug と同じ防壁 (isKnownRoot)。file は内蔵既定の対象 (root 相対)
app.get('/api/debug/configs', (req, res) => {
  const root = typeof req.query.root === 'string' ? req.query.root : '';
  if (!root || !isKnownRoot(root) || !fs.existsSync(root)) {
    res.status(400).json({ error: '登録済みリポジトリーの配下ではありません' });
    return;
  }
  const text = readLaunchJson(root);
  const parsed = text === null ? { configs: [], warnings: [] } : parseLaunchConfigs(text);
  const file = typeof req.query.file === 'string' ? req.query.file : '';
  res.json({
    configs: parsed.configs.map((c) => ({ name: c.name, type: c.type, request: c.request })),
    warnings: parsed.warnings,
    default: { available: file !== '' && defaultAvailable(root, file, { exists: (abs) => fs.existsSync(abs), listDir: fsListDir }) },
  });
});

/**
 * `/ws/lsp?root=` は任意ディレクトリーでのプロセス起動になるので、`/api/fs/*` (読み書きのみ) より
 * 重い防壁を置く: 登録済み repo か、その走査で見つかった worktree の配下だけを受ける。
 */
function isKnownRoot(root: string): boolean {
  let repos: config.RepoConfig[];
  try {
    repos = config.loadConfig().repos;
  } catch {
    return false;
  }
  const abs = path.resolve(root);
  if (repos.some((r) => contains(r.path, abs))) return true;
  for (const paths of worktreeCache.values()) if (paths.some((wt) => contains(wt, abs))) return true;
  return false;
}

// ---- metrics -----------------------------------------------------------------

app.get('/api/metrics/config', (_req, res) => {
  res.json(metricsInfo());
});

// tier は 'off' | 'anon' のみ受け付ける (dev は環境変数か config.json の手編集でのみ)。
// 型は typeof で絞り、配列・オブジェクトは 400。環境変数で固定されているときは 409。
app.put('/api/metrics/config', (req, res) => {
  const body: unknown = req.body;
  const tier = body !== null && typeof body === 'object' ? (body as { tier?: unknown }).tier : undefined;
  if (!isUserSettableTier(tier)) {
    res.status(400).json({ error: "tier は 'off' か 'anon' を指定してください" });
    return;
  }
  if (metricsInfo().locked) {
    res.status(409).json({ error: 'メトリクスの tier は環境変数 MORI_METRICS で固定されています' });
    return;
  }
  res.json(setMetricsTier(tier));
});

// dev 層のみ: V8 ヒープスナップショット。off/anon では存在しないルートとして 404。
app.post('/api/metrics/heap-snapshot', asyncHandler(async (_req, res) => {
  if (metricsInfo().tier !== 'dev') {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json(await writeHeapSnapshot());
}));

// 匿名メトリクスの診断バンドル。現在の tier に関係なく、溜まっている anon データを gzip で返す。
app.get('/api/metrics/export', (_req, res) => {
  const { gz, files, lines } = buildAnonBundle(packageVersion());
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${bundleFileName()}"`);
  res.setHeader('X-Mori-Metrics-Files', String(files));
  res.setHeader('X-Mori-Metrics-Lines', String(lines));
  res.send(gz);
});

// クライアントのバッチ。サーバーの tier が off なら読まずに捨てる (204)。本文の上限・件数・
// 形は metrics/ingest.ts が検査し、内容の匿名性はサーバーの tier で writeRecord が判定する。
app.post('/api/metrics/ingest', (req, res) => {
  if (metricsInfo().tier === 'off') {
    res.status(204).end();
    return;
  }
  const lengthHeader = req.get('content-length');
  const contentLength = lengthHeader !== undefined && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
  const result = ingestClientRecords(req.body, contentLength, (record) => writeRecord(record, 'client'));
  if (result.rejected === 'too-large') {
    res.status(413).json({ error: 'metrics batch too large' });
    return;
  }
  if (result.rejected !== null) {
    res.status(400).json({ error: `invalid metrics batch (${result.rejected})` });
    return;
  }
  if (result.dropped > 0) metrics.count('metrics.self.ingestDropped', result.dropped);
  res.json({ accepted: result.accepted, dropped: result.dropped });
});

// ---- client (dev: Vite middleware / otherwise: production build) -------------

if (process.env.NODE_ENV === 'development') {
  // `npm run dev` でも `npm start` と同じ origin (http://localhost:3711) で開けるよう、
  // Vite を別ポートの別プロセスにせず Express に載せる。UI 設定 (テーマ・言語・
  // タイル配置・選択中 worktree 等) は origin ごとの localStorage にあるので、
  // ポートが違うと dev と start で別プロファイルになってしまう。
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({
    configFile: path.resolve(__dirname, '../vite.config.ts'),
    server: { middlewareMode: true },
  });
  // 未定義の /api は本番同様 404 にする (Vite の SPA フォールバックに index.html を返させない)。
  // Express 5 の app.use(RegExp) は全文一致 (実測: 前方一致形だと /api/nope が素通りする)
  app.use(/^\/(api|ws)(\/.*)?$/, (_req, res) => res.sendStatus(404));
  app.use(vite.middlewares);
} else {
  // Resolve the built client for both layouts:
  //   source:   server/index.ts      -> ../client/dist
  //   packaged: dist/server/index.js -> ../../client/dist
  const clientDist = [
    path.resolve(__dirname, '../client/dist'),
    path.resolve(__dirname, '../../client/dist'),
  ].find((p) => fs.existsSync(path.join(p, 'index.html')));
  if (clientDist) {
    app.use(express.static(clientDist));
    app.get(/^\/(?!api|ws).*/, (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
  }
}

// ---- error handling ----------------------------------------------------------

// 最終防波堤: asyncHandler の網から漏れた同期 throw や body-parser のエラーを
// JSON 500 に統一する。4 引数シグネチャが Express にエラーミドルウェアとして
// 認識される条件のため _next を省略しない。
app.use(
  (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[mori] request error:', err);
    if (res.headersSent) return;
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  },
);

// ---- server + websocket ------------------------------------------------------

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  // WebSocket は CORS の対象外なので、ここで断らないと別のサイトからターミナルへ入力できる
  if (!allowedRequest(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const url = new URL(req.url ?? '', 'http://localhost');
  if (url.pathname === '/ws/term') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/term');
      const id = url.searchParams.get('id') ?? '';
      if (!ptyManager.attach(id, ws)) {
        ws.send(JSON.stringify({ type: 'error', message: 'ターミナルが見つかりません' }));
        ws.close();
        return;
      }
      keepAlive(ws);
    });
  } else if (url.pathname === '/ws/agent') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/agent');
      const id = url.searchParams.get('id') ?? '';
      // chat (SDK) でなければ CLI (PTY) セッションを同じプロトコルで見せる (ptyChat.ts)
      if (!agentManager.attach(id, ws) && !ptyChat.attach(id, ws)) {
        ws.send(JSON.stringify({ type: 'error', message: 'セッションが見つかりません' }));
        ws.close();
        return;
      }
      keepAlive(ws);
    });
  } else if (url.pathname === '/ws/events') {
    // 全セッションのステータス変化を購読するグローバルチャンネル (通知・要対応キュー用)。
    // PTY と chat の両マネージャーが sessionEvents 経由で流す
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/events');
      attachEvents(ws);
      keepAlive(ws);
    });
  } else if (url.pathname === '/ws/lsp') {
    // 素の JSON-RPC (LSP)。keepAlive の {type:'ping'} は JSON-RPC に type が無いので衝突しない
    const root = url.searchParams.get('root') ?? '';
    const server = url.searchParams.get('server') ?? 'typescript';
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/lsp');
      if (!root || !isKnownRoot(root) || !fs.existsSync(root) || !isServerId(server) || lspConfig()[server].mode !== 'lsp') {
        // クライアントが再接続ループに入らないよう、閉じる前に refused を告げる
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: '$/mori/status', params: { state: 'disabled', refused: true } }));
        ws.close(4003, 'lsp unavailable for this root');
        return;
      }
      attachLsp(ws, root, lspHost, server);
      keepAlive(ws);
    });
  } else if (url.pathname === '/ws/debug') {
    // 素の DAP + sessionId。1 接続 = 1 デバッグ実行 = アダプタープロセス 1 本 (server/debug/session.ts)
    const root = url.searchParams.get('root') ?? '';
    const adapter = url.searchParams.get('adapter') ?? 'node';
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/debug');
      if (!root || !isKnownRoot(root) || !fs.existsSync(root) || !isAdapterId(adapter)) {
        ws.send(JSON.stringify({ type: 'event', event: 'mori/status', body: { state: 'failed', error: '登録済みリポジトリーの配下ではありません', refused: true } }));
        ws.close(4003, 'debug unavailable for this root');
        return;
      }
      // C# は netcoredbg が PATH の dotnet を要る (DOTNET_ROOT だけでは configurationDone が 0x80070002)。LSP と同じ knob で PATH に重ねる
      attachDebug(ws, root, {
        adapter,
        config: debugConfig()[adapter],
        toolsDir: TOOLS_DIR,
        env: adapter === 'csharp' ? () => launchEnv(lspConfig().csharp, terminalEnv(), process.platform) : undefined,
      });
      keepAlive(ws);
    });
  } else if (url.pathname === '/ws/vnc') {
    // noVNC → ホストの VNC サーバーへの生 RFB ブリッジ。接続先はサーバー側設定のみで
    // 決まり、クエリパラメーターは意図的に読まない (読んだらオープンプロキシになる)。
    // 生バイナリを流すので keepAlive は付けない (JSON の pong が RFB を壊す)。
    wss.handleUpgrade(req, socket, head, (ws) => {
      instrumentSocket(metrics, ws, '/ws/vnc');
      attachVncBridge(ws);
    });
  } else {
    socket.destroy();
  }
});

// 待ち受けの成否。起動側 (bin/mori.js → Electron 版) はポートへの疎通ではなくこれを待つ — 疎通で
// 判定すると、同じポートで別の mori が動いているときにそちらを自分と取り違える (2026-11-20、
// デスクトップ版の更新試験で実際に別インスタンスの画面を映した)
export const listening = new Promise<void>((resolve) => server.once('listening', resolve));

// 待ち受けに失敗したら終了する。上の uncaughtException に任せるとプロセスだけが生き残り、
// ポートを持たないサーバーが居座る (起動側からは「まだ起動中」に見え続ける)
server.on('error', (err: NodeJS.ErrnoException) => {
  if (server.listening) {
    console.error('[mori] server error:', err);
    return;
  }
  console.error(
    err.code === 'EADDRINUSE'
      ? `[mori] ポート ${PORT} は使用中です。別の mori が動いていないか確認するか、~/.mori/config.json の "port" (または --port) で別のポートを指定してください。`
      : `[mori] ${HOST}:${PORT} で待ち受けられませんでした: ${err.message}`,
  );
  process.exit(1);
});

// 記録を読むのは非同期なので、待ち受けの前に済ませておく (作り直すのは待ち受けの直後)
const terminalRecords = await loadRecords(PORT);

server.listen(PORT, HOST, () => {
  console.log(`[mori] server: http://localhost:${PORT}`);
  console.log(`[mori] mode: ${process.env.NODE_ENV ?? 'development'}`);
  // どちらの ConPTY で動いているかは外から見分けにくい (プロセスツリーに
  // OpenConsole.exe が出るか、node が node_modules 配下の conpty.dll を
  // ロードしているかを見るしかない)。正常時にも 1 行出しておく。
  const conpty = conptyMode();
  if (conpty) {
    console.log(`[mori] ConPTY: ${conpty}`);
  }
  // フック資材を起動時に書き出す。「✦ Claude 起動」でも生成されるが、それを待つと
  // 更新直後の設定ファイルが旧版のまま残り、(1) 新版が有効なのか設定を見ても
  // 確認できない (2) 旧転送スクリプト deck-hook.mjs が掃除されない
  // (3) `claude --settings ~/.mori/hook-settings.json` を手で叩くと
  // 旧設定で起動する、の 3 つが起きる。ポートは起動時点で確定しているので待つ理由もない。
  try {
    ensureHookAssets(PORT);
  } catch (err) {
    // 書けなくても起動は続ける (検知が TUI ヒューリスティックのみに落ちるだけ)。
    console.warn('[mori] フック資材を書き出せませんでした:', err);
  }
  restoreTerminals(ptyManager, PORT, terminalRecords);
  // hooks が丸ごと無効化される設定を早めに気づけるようにする (無音で
  // ヒューリスティック検知のみに落ちるのが一番わかりにくい)。
  warnIfHooksBlocked(PORT, (message) => console.warn(`[mori] ${message}`));
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
    console.warn(
      `[mori] ******************************************************************\n` +
      `[mori] 警告: ${HOST} にバインドしています。deck は認証を持たず、到達できる\n` +
      `[mori] 相手すべてにフルアクセスのターミナル・ファイル編集・VNC 操作を許します。\n` +
      `[mori] 信頼できるネットワーク (VPN/トンネル内など) でのみ使用してください。\n` +
      `[mori] ******************************************************************`,
    );
  }
});
