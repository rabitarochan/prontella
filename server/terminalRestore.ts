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
// - Claude が動いていた端末は Claude を起動し、会話が分かればその続きから開く。それ以外の端末は、同じ
//   フォルダーの新しいシェルになる。実行中だったコマンドは再実行しない (何度実行してもよいか分からない)。
// - エージェント (Agent SDK) のタブは対象外。会話の一覧から再開する (agentSession.ts)。

export interface TerminalRecord {
  id: string;
  cwd: string;
  /** Claude が動いている (起動した直後も含む)。 */
  claude: boolean;
  /** Claude が開いている会話。まだ分からなければ null。 */
  conversation: string | null;
}

/** ポートごとに分ける: 画面の配置も、localStorage がポートごとに分かれている。 */
function recordsFile(port: number): string {
  return path.join(CONFIG_DIR, `terminals-${port}.json`);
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
export async function loadRecords(port: number): Promise<TerminalRecord[]> {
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
        const known = r.conversation && (await findHistoryEntry(r.cwd, r.conversation).catch(() => null));
        return known ? r : { ...r, conversation: null };
      }),
  );
}

/**
 * 端末を作り直し、以後の変化を保存し続ける。待ち受けを始めた直後に、同期で呼ぶこと — 最初の
 * リクエストに空の一覧を返すと、画面が「全部終わった」と見て配置から落とす。
 */
export function restoreTerminals(manager: PtyManager, port: number, records: TerminalRecord[]): void {
  const file = recordsFile(port);
  // 先に消す: 作り直す途中でサーバーごと落ちる端末があっても、次の起動で同じ所を踏まない
  fs.rmSync(file, { force: true });
  for (const { id, cwd, claude, conversation } of records) {
    try {
      // 同じ会話を 2 つの端末で開いていたら、続きから開くのは 1 つだけ (同時に書くと記録が枝分かれする)
      const resume = conversation && !manager.findByClaudeSession(conversation) ? conversation : undefined;
      manager.create(cwd, claude ? 'claude' : undefined, resume, id);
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
