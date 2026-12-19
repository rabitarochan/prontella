import fs from 'node:fs';
import path from 'node:path';
import { isClaudeSessionId } from './claudeSessionId.js';
import { CONFIG_DIR, writeJsonAtomic } from './config.js';
import type { PtyManager } from './pty.js';
import { findHistoryEntry } from './sessionHistory.js';

// サーバーを起動し直したとき (更新の適用・クラッシュ・終了して起動) に、開いていたターミナルを作り直す。
//
// - **同じ id で作り直す**。画面の配置 (タイルの本体・右ペイン・下ペイン・グループ分割) は端末の id で
//   localStorage に保存されているので、id が同じなら画面側は何もしなくても元の場所に出る。
// - Claude が動いていた端末は Claude を起動し、会話が分かればその続きから開く。それ以外の端末は、最後に
//   いたフォルダーの新しいシェルになる。実行中だったコマンドはプロンプトに打ち込むだけで、Enter は押さない
//   (何度実行してもよいかは、利用者にしか分からない)。フォルダーとコマンドはシェル自身が書く (SHELL_SCRIPT)。
// - エージェント (Agent SDK) のタブは対象外。会話の一覧から再開する (agentSession.ts)。

export interface TerminalRecord {
  id: string;
  cwd: string;
  /** Claude が動いている (起動した直後も含む)。 */
  claude: boolean;
  /** Claude が開いている会話。まだ分からなければ null。 */
  conversation: string | null;
}

/** 作り直すときに、記録に足して使うもの (シェルが書いた状態から)。 */
export interface RestoreItem extends TerminalRecord {
  /** シェルを開くフォルダー。端末の cwd (どの worktree の端末か) とは別の、最後にいたフォルダー。 */
  startIn?: string;
  /** プロンプトに打ち込んでおくコマンド (止まったときに動いていたもの)。 */
  prefill?: string;
}

/** ポートごとに分ける: 画面の配置も、localStorage がポートごとに分かれている。 */
function recordsFile(port: number): string {
  return path.join(CONFIG_DIR, `terminals-${port}.json`);
}

/** シェルが自分の状態を書くフォルダー。ポートごと: 掃除するときに、別のポートのサーバーの端末に触れない。 */
function shellStateDir(port: number): string {
  return path.join(CONFIG_DIR, `terminals-${port}`);
}

/** シェルに環境変数 MORI_SHELL_STATE で渡す、その端末の状態ファイル。 */
export function shellStateFile(port: number, id: string): string {
  return path.join(shellStateDir(port), `${id}.json`);
}

/** シェルが書いた状態。command は、止まったときに実行中だったコマンド (無ければ null)。 */
export interface ShellState {
  cwd: string | null;
  command: string | null;
}

export function parseShellState(text: string): ShellState | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { cwd, command } = value as Record<string, unknown>;
  return {
    cwd: typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null,
    // プロンプトに打ち込むので、改行などの制御文字があれば捨てる (Enter を待たずに実行されてしまう)
    command:
      // eslint-disable-next-line no-control-regex
      typeof command === 'string' && command.trim() && command.length <= 4_000 && !/[\x00-\x1f\x7f-\x9f]/.test(command)
        ? command
        : null,
  };
}

function readShellState(port: number, id: string): ShellState | null {
  try {
    return parseShellState(fs.readFileSync(shellStateFile(port, id), 'utf8'));
  } catch {
    return null; // まだ何も実行していない / pwsh 以外のシェル
  }
}

/**
 * pwsh / Windows PowerShell に起動引数で渡すシェル連携。コマンドを受け取ったときに、そのコマンドと
 * フォルダーを MORI_SHELL_STATE へ書き、次のプロンプトで「実行中のコマンドは無い」と書き直す。
 * 新しいシェルは何か実行するまで書かない — 打ち込んだコマンドを実行しないまま、もう一度再起動しても残る。
 *
 * - PSReadLine の PSConsoleHostReadLine を包む (VS Code のシェル連携と同じ場所)。PSReadLine が無い
 *   (画面読み上げのモード等) ときは何もしない
 * - 包んだ関数を呼ぶと、直前のコマンドの成否 ($?) が失われ、失敗したときに赤くなるプロンプトの `>` が
 *   変わらなくなる。失敗だったら失敗する文を 1 つ実行してから呼ぶ (pwsh 7 / 5.1 で実測)
 * - ファイルではなく -EncodedCommand で渡す: Windows PowerShell の既定の実行ポリシーはスクリプトを拒む
 */
const SHELL_SCRIPT = String.raw`
if ($env:MORI_SHELL_STATE -and (Test-Path Function:\PSConsoleHostReadLine)) {
  $global:__moriReadLine = $function:PSConsoleHostReadLine
  $global:__moriRan = $false
  $global:__moriLast = ''
  function global:__moriSave($command) {
    try {
      $loc = $ExecutionContext.SessionState.Path.CurrentLocation
      $cwd = $null
      if ($loc.Provider.Name -eq 'FileSystem') { $cwd = $loc.ProviderPath }
      $json = ConvertTo-Json -Compress ([ordered]@{ cwd = $cwd; command = $command })
      if ($json -ne $global:__moriLast) {
        [IO.File]::WriteAllText($env:MORI_SHELL_STATE, $json)
        $global:__moriLast = $json
      }
    } catch {}
  }
  function global:PSConsoleHostReadLine {
    $ok = $?
    if ($global:__moriRan) { __moriSave $null }
    if (-not $ok) { Write-Error '' -ErrorAction Ignore }
    $line = & $global:__moriReadLine
    if ($line -and $line.Trim() -and $line -notmatch '[\r\n]') {
      $global:__moriRan = $true
      __moriSave $line.Trim()
    }
    $line
  }
}
`;

/** シェル連携の起動引数。pwsh と Windows PowerShell のときだけ。 */
export function shellIntegrationArgs(shell: string): string[] {
  if (!/^(pwsh|powershell)(\.exe)?$/i.test(path.basename(shell))) return [];
  return ['-NoExit', '-EncodedCommand', Buffer.from(SHELL_SCRIPT, 'utf16le').toString('base64')];
}

/** 保存ファイルの中身の検証。形の違う要素は捨てる (conversation はシェルのコマンドに載るので UUID だけ通す)。 */
export function parseRecords(value: unknown): TerminalRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v: unknown) => {
    if (typeof v !== 'object' || v === null) return [];
    const { id, cwd, claude, conversation } = v as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}$/.test(id) || typeof cwd !== 'string') return [];
    return [{ id, cwd, claude: claude === true, conversation: isClaudeSessionId(conversation) ? conversation : null }];
  });
}

/**
 * 前回開いていた端末。フォルダーが無くなったものは落とし、記録の無い会話 (起動しただけで何も
 * 話していない等) は null にする — `claude --resume` がエラーで終わらず、新しい会話で開くように。
 */
export async function loadRecords(port: number): Promise<RestoreItem[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(recordsFile(port), 'utf8'));
  } catch {
    return []; // 初回 / 壊れている
  }
  return Promise.all(
    parseRecords(raw)
      .filter((r) => fs.existsSync(r.cwd))
      .map(async (r) => {
        const state = readShellState(port, r.id);
        const startIn = state?.cwd && state.cwd !== r.cwd && fs.existsSync(state.cwd) ? state.cwd : undefined;
        // Claude の端末は会話の続きを開くので、コマンドは打ち込まない
        const prefill = !r.claude && state?.command ? state.command : undefined;
        // 会話の記録は、Claude を起動したフォルダーの下にある
        const known = r.conversation && (await findHistoryEntry(startIn ?? r.cwd, r.conversation).catch(() => null));
        return { ...r, conversation: known ? r.conversation : null, startIn, prefill };
      }),
  );
}

/**
 * 端末を作り直し、以後の変化を保存し続ける。待ち受けを始めた直後に、同期で呼ぶこと — 最初の
 * リクエストに空の一覧を返すと、画面が「全部終わった」と見て配置から落とす。
 */
export function restoreTerminals(manager: PtyManager, port: number, records: RestoreItem[]): void {
  const file = recordsFile(port);
  // 先に消す: 作り直す途中でサーバーごと落ちる端末があっても、次の起動で同じ所を踏まない
  fs.rmSync(file, { force: true });
  // 作り直さない端末の状態を消す。作り直す端末の分は残す: 新しいシェルは何か実行するまで書かない
  const stateDir = shellStateDir(port);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const keep = new Set(records.map((r) => `${r.id}.json`));
    for (const name of fs.readdirSync(stateDir)) if (!keep.has(name)) fs.rmSync(path.join(stateDir, name), { force: true });
  } catch (err) {
    console.warn('[mori] シェルの状態のフォルダーを用意できませんでした:', err);
  }
  for (const { id, cwd, claude, conversation, startIn, prefill } of records) {
    try {
      // 同じ会話を 2 つの端末で開いていたら、続きから開くのは 1 つだけ (同時に書くと記録が枝分かれする)
      const resume = conversation && !manager.findByClaudeSession(conversation) ? conversation : undefined;
      manager.create(cwd, claude ? 'claude' : undefined, resume, { id, startIn, prefill });
    } catch (err) {
      console.warn(`[mori] ターミナルを復元できませんでした (${cwd}):`, err);
    }
  }
  if (records.length > 0) console.log(`[mori] ターミナルを ${records.length} 個復元しました`);

  let saved = '[]';
  const save = () => {
    const now = manager.records();
    const json = JSON.stringify(now);
    if (json === saved) return;
    saved = json;
    try {
      writeJsonAtomic(file, now);
    } catch (err) {
      console.warn('[mori] ターミナルの一覧を保存できませんでした:', err);
    }
  };
  save();
  setInterval(save, 1_000).unref();
}
