export type AgentStatus = 'busy' | 'waiting' | 'idle' | 'shell' | 'none';

export interface BranchStatus {
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
}

// server/git.ts の GitOperation と手動同期(共有型機構がないため)
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

// server/git.ts の GitOperationAction と手動同期(共有型機構がないため)。merge に
// 'skip' を渡すと 400(POST /api/git/operation 参照)。
export type GitOperationAction = 'continue' | 'abort' | 'skip';

// server/git.ts の ConflictSide と手動同期(共有型機構がないため)
export type ConflictSide = 'ours' | 'theirs';

// server/git.ts の ResetMode と手動同期(共有型機構がないため)
export type ResetMode = 'soft' | 'mixed' | 'hard';

// server/config.ts の WorktreeLayout と手動同期(共有型機構がないため)
export type WorktreeLayout = 'nested' | 'ghq';

export interface Worktree {
  path: string;
  head: string;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  status: BranchStatus | null;
  agent: { status: AgentStatus; terminalId: string | null };
}

// GET /api/repos のレスポンス形状。server/index.ts と手動同期(共有型機構がないため)。
// archived を判別子とする discriminated union — アーカイブ済みは git を一切実行しないため
// worktrees/gitMode/error を持たない(存在しないことを型で保証し、既存コードの
// `repo.worktrees` 走査が無言で空配列を返す事故を防ぐ)。
export interface ActiveRepo {
  id: string;
  path: string;
  name: string;
  pinned: boolean;
  archived: false;
  /**
   * 所属グループの id (RepoGroup.id)。null / 欠落 / 存在しない id は「グループなし」。
   * ピン留め中も保持される (解除すると元のグループへ戻る)。optional なのは `archived` と
   * 同じ理由 — キーが落ちた応答で全件が行方不明にならない向きに倒す。
   */
  group?: string | null;
  gitMode: 'root' | 'subdir' | 'none'; // GET /api/repos が実行時判定で付与
  worktrees: Worktree[];
  error: string | null;
}

export interface ArchivedRepo {
  id: string;
  path: string;
  name: string;
  pinned: false;
  archived: true;
  /** アーカイブ中も保持される (表示はアーカイブ欄に平坦に並べる。解除で元のグループへ戻る)。 */
  group?: string | null;
  /** サーバーのメモリーキャッシュ由来。git は実行されない。無ければ [] */
  knownWorktreePaths: string[];
}

export type Repo = ActiveRepo | ArchivedRepo;

// サイドバーのグループ定義。GET /api/repo-groups の要素で、配列順が表示順。
// server/config.ts の RepoGroupConfig と手動同期(共有型機構がないため)。
export interface RepoGroup {
  id: string;
  name: string;
}

// サイドバーの並び・所属を変える API (PUT /api/repos/order・PATCH /api/repos/:id・
// /api/repo-groups 系) のレスポンス要素。server/index.ts と手動同期(共有型機構がないため)。
export interface RepoMeta {
  id: string;
  pinned: boolean;
  archived: boolean;
  group?: string | null;
}

/** 上記 API の共通レスポンス。成功時は repos と groups が必ず両方返る (server の sendLayout)。 */
export interface RepoLayoutResponse {
  repos: RepoMeta[];
  groups: RepoGroup[];
}

/** PUT /api/repos/order の `move`。DnD やメニューで 1 件の所属 / ピン留めを同時に変える。 */
export interface RepoMove {
  id: string;
  /** undefined = 変更なし / null = グループなしへ / 文字列 = グループ id */
  group?: string | null;
  pinned?: boolean;
}

export interface StatusFile {
  path: string;
  origPath: string | null;
  staged: string;
  unstaged: string;
  untracked: boolean;
  conflicted: boolean;
}

export interface LogEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  date: string; // committer date (ISO 8601)
  subject: string;
  refs: string;
  // opts.path (ファイル履歴, 6.3) 指定時のみ設定される。server/git.ts の LogEntry と手動同期
  // (共有型機構がないため)。
  path?: string;
  origPath?: string | null;
}

// server/git.ts の BranchInfo と手動同期(共有型機構がないため)
export interface BranchInfo {
  name: string;
  hash: string;
  current: boolean;
  remote: boolean;
  worktreePath: string | null;
  upstream: string | null; // 例 'origin/main'(表示用)
  upstreamFullRef: string | null; // 例 'refs/remotes/origin/main'
  upstreamRemote: string | null; // 例 'origin'
  upstreamRemoteRef: string | null; // 例 'refs/heads/main' — 短縮名 'main' のこともある
  ahead: number | null; // 不明は null(0 ではない)
  behind: number | null;
  upstreamGone: boolean;
  pushRemote: string | null; // %(push:remotename)。upstreamRemote と異なれば三角ワークフロー
  pushRef: string | null; // %(push)。空 = git がプッシュ先を一意に解決できない
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size: number;
}

// server/editorconfig.ts の EditorConfigSettings と手動同期(共有型機構がないため)
export interface EditorConfigSettings {
  indentStyle?: 'tab' | 'space';
  indentSize?: number;
  tabWidth?: number;
  endOfLine?: 'lf' | 'crlf';
  charset?: 'latin1' | 'utf-8' | 'utf-8-bom' | 'utf-16be' | 'utf-16le';
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

// server/files.ts の FileContent と手動同期(共有型機構がないため)
export interface FileContent {
  path: string;
  content: string | null;
  binary: boolean;
  tooLarge: boolean;
  size: number;
  encoding: string | null; // binary / tooLarge のとき null
  hasBom: boolean;
  editorconfig: EditorConfigSettings | null;
}

export interface TreeStatusEntry {
  path: string;
  state: 'new' | 'modified' | 'ignored';
  dir: boolean;
}

export interface StashEntry {
  ref: string;
  message: string;
}

// server/git.ts の TagInfo と手動同期(共有型機構がないため)
export interface TagInfo {
  name: string;
  hash: string;
}

// server/git.ts の RemoteInfo と手動同期(共有型機構がないため)
export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface CommitFile {
  path: string;
  origPath: string | null;
  status: string;
}

// GET /api/git/diff-pair のレスポンスと手動同期(共有型機構がないため)
export interface DiffPair {
  original: string;
  modified: string;
  binary: boolean;
  tooLarge: boolean;
  /** 両側のデコードに使ったエンコーディング。binary / 両側不在なら null。保存時にこれを使う。 */
  encoding: string | null;
  /** 検出側に BOM が付いていたか。保存時に BOM を維持するために使う。 */
  hasBom: boolean;
  /** scope=worktree でファイルが作業ツリーに無い(削除済み)。編集不可の判定に使う。 */
  modifiedMissing: boolean;
}

// GET /api/git/index-content のレスポンスと手動同期。
// tracked=false は「index に無い」(未追跡 / 削除済み)。content が '' の追跡ファイルと
// 区別する必要があるため boolean を別に持つ。
export interface IndexContent {
  content: string | null;
  encoding: string | null;
  tracked: boolean;
  binary: boolean;
  tooLarge: boolean;
}

// server/diffPatch.ts の DiffHunk と手動同期(共有型機構がないため)
export interface DiffHunk {
  header: string;
  lines: string[];
}

// GET /api/git/diff-hunks のレスポンス形状。server/index.ts と手動同期(共有型機構がないため)
export interface DiffHunksResult {
  header: string;
  hunks: DiffHunk[];
  hunkCount: number;
  // hunks と同順・同長。楽観ロック用ハッシュ(server/diffPatch.ts の hashHunk)。
  // POST /api/git/apply-hunks の expectedHunkHashes にそのまま echo する。
  hunkHashes: string[];
}

// server/git.ts の BlameLine と手動同期(共有型機構がないため)
export interface BlameLine {
  hash: string;
  author: string;
  authorTime: number; // unix epoch 秒
  summary: string;
  path: string;
  line: number;
  origLine: number;
  content: string;
}

// GET /api/git/blame のレスポンス形状。server/index.ts と手動同期(共有型機構がないため)
export interface BlameResult {
  lines: BlameLine[];
  encoding: string | null; // バイナリ判定時・tooLarge 時は null
  // バイナリ判定、または UTF-16 等での行復元の整合性検証失敗(6.5R R-1)のとき true
  binary: boolean;
  tooLarge: boolean; // ファイルが大きすぎるとき true(6.5R R-3、files.ts の MAX_FILE_SIZE と同一閾値)
  notFound: boolean; // 未追跡ファイル等、blame 対象の履歴が無いとき true(6.5R R-4)
}

export interface SearchMatch {
  line: number; // 1-based
  column: number; // 1-based, UTF-16 code units
  preview: string;
  ranges: [number, number][]; // highlight ranges in preview, [start, end)
}

export interface SearchFileResult {
  path: string;
  matches: SearchMatch[];
}

export interface SearchTextResponse {
  results: SearchFileResult[];
  fileCount: number;
  matchCount: number;
  limitHit: boolean;
}

/**
 * hook 由来の「いま何をしているか」。server/pty.ts の AgentActivity と手動同期
 * (共有型機構がないため)。hook が 1 度も届いていないセッションは null。
 */
export interface AgentActivity {
  /** リードが実行中のツールの要約 ("Bash: npm test")。無ければ null。 */
  tool: string | null;
  toolSince: number | null;
  subagents: AgentSubagent[];
  /** background_tasks にサブエージェント以外の走行中タスクが載っている。 */
  backgroundTask: boolean;
}

export interface TerminalSession {
  id: string;
  cwd: string;
  title: string;
  /** 'pty' = ターミナル、'sdk' = Agent SDK チャット。server/pty.ts SessionInfo と手動同期 */
  kind: 'pty' | 'sdk';
  status: AgentStatus;
  claudeDetected: boolean;
  createdAt: number;
  lastOutputAt: number;
  statusSince: number;
  activity: AgentActivity | null;
  /** タイムラインカードから答えられる要求。SDK は全ての許可要求、PTY は AskUserQuestion / プラン承認だけ */
  requests?: AgentPermissionRequest[];
}

// タイムライン。server/timeline/store.ts の Report と手動同期 (共有型機構がないため)。
/** instruction = 人の指示 / working = 途中経過 / done = ターン最後の報告 / blocked = 旧データのみ */
export type ReportState = 'working' | 'done' | 'blocked' | 'instruction';
export interface Report {
  id: number;
  term: string;
  cwd: string;
  ts: number;
  /** 投稿時点のセッション種別とタイトル。列追加前の行は '' */
  kind: 'pty' | 'sdk' | '';
  title: string;
  state: ReportState;
  /** 本文 */
  done: string;
}

// Claude のプラン使用量。server/usage.ts の UsageSnapshot と手動同期
// (共有型機構がないため)。
export interface UsageWindow {
  /** 枠の使用率 0-100。取得できないときは null。 */
  utilization: number | null;
  /** ISO 8601。枠が未アクティブのときは null になりうる。 */
  resetsAt: string | null;
}

export interface UsageModelWindow extends UsageWindow {
  /** サーバー supplied のラベル ('Fable' 等)。 */
  displayName: string;
}

export interface UsageSnapshot {
  subscriptionType: string | null;
  /** false = プラン制限が適用されない (API キー / Bedrock / Vertex) か取得失敗。 */
  available: boolean;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  modelScoped: UsageModelWindow[];
  fetchedAt: number;
}

// chat (Agent SDK) セッションの構造化イベント。server/agentSession.ts と手動同期
// (共有型機構がないため)。
export type AgentChatEvent =
  | { kind: 'user'; text: string; images?: number; ts: number }
  | { kind: 'assistant'; text: string; ts: number }
  | { kind: 'command_output'; text: string; ts: number }
  | { kind: 'thinking'; text: string; ts: number }
  | { kind: 'tool_use'; id: string; tool: string; input: unknown; ts: number }
  | { kind: 'tool_result'; toolUseId: string; text: string; isError: boolean; ts: number }
  | { kind: 'permission'; tool: string; decision: 'allow' | 'always' | 'deny'; ts: number }
  | { kind: 'result'; subtype: string; costUsd: number | null; durationMs: number | null; ts: number }
  // 会話の圧縮 (compaction) の境界。これより前は、モデルの手元では要約に置き換わっている
  | { kind: 'compact'; trigger: 'manual' | 'auto'; preTokens: number | null; postTokens: number | null; durationMs: number | null; ts: number }
  | { kind: 'error'; message: string; ts: number };

export interface AgentPermissionRequest {
  requestId: string;
  tool: string;
  input: unknown;
  /** SDK ブリッジが組み立てた許可プロンプト文 ("Claude wants to read foo.txt" 相当) */
  title: string | null;
  description: string | null;
  /** true なら「常に許可 (このセッション)」を選べる */
  canAlways: boolean;
}

export interface AgentSessionMeta {
  model: string | null;
  permissionMode: string | null;
  effort: string | null;
  thinking: boolean;
  /** リモートコントロール接続中の claude.ai セッション URL (SDK チャットのみ) */
  remoteUrl?: string | null;
  /** 選んでいるモデル一覧の行 (AgentModelInfo.value)。model は解決済み id。分からなければ null (SDK チャットのみ) */
  modelChoice?: string | null;
  /** 会話を圧縮している最中か (SDK チャットのみ) */
  compacting?: boolean;
}

/** コンテキスト使用量 (server/agentSession.ts stats と手動同期) */
export interface AgentSessionStats {
  contextTokens: number | null;
  contextWindow: number | null;
}

/**
 * 稼働中のサブエージェント。PTY (hook 由来) と Agent SDK チャットの両方が同じ形を返す。
 * server/claudeHookState.ts の HookSubagent / server/agentSession.ts subagents と手動同期。
 */
export interface AgentSubagent {
  id: string;
  name: string;
  description: string;
  startedAt: number;
  /** 子の最新ツール ("Grep: hooks")。無ければ空文字。 */
  activity: string;
  /** 'idle' = 生きているがターン待ち (実行中の判定には数えない)。PTY 経路のみ。 */
  state?: 'working' | 'idle';
}

export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
}

/** 選択可能なモデル (server/agentSession.ts models — SDK supportedModels 由来) */
export interface AgentModelInfo {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

/**
 * worktree の以前の会話 (server/sessionHistory.ts の HistoryEntry + 開いているタブ。手動同期)。
 * Claude Code 自身が残している記録なので、CLI・エージェント・VS Code 拡張のどれで始めた会話も載る。
 */
export interface SessionHistoryEntry {
  /** Claude Code の会話 ID。再開の鍵。 */
  sessionId: string;
  /** 付けた名前 / 自動の要約 / 最初の指示のどれか (1 行)。無ければ空文字。 */
  title: string;
  updatedAt: number;
  branch: string | null;
  /** この会話を開いているタブ (セッション)。開いていれば再開はできず、そのタブへ移動する。 */
  open: { id: string; kind: 'pty' | 'sdk' } | null;
}

/** 再開できる保存済みエージェントセッション (server/agentSession.ts resumable) */
export interface AgentResumableSession {
  deckId: string;
  title: string;
  cwd: string;
  savedAt: number;
  /** 最初の指示の先頭 (1 行・80 文字まで)。無ければ空文字 */
  preview: string;
}
