import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * タイムライン (timeline) の永続ストア。SQLite (Node 組み込みの node:sqlite、依存追加なし)。
 * ファイルは ~/.prontella/timeline.db。テストは ':memory:' で開く。
 *
 * 1 行 = 人の指示 1 件、またはエージェントがツールの合間に書いた本文 1 片
 * (server/timeline/capture.ts が機械的に拾う。エージェントに投稿はさせない)。
 */

/** instruction = 人の指示 / working = 途中経過 / done = ターン最後の報告 / blocked = 旧データのみ */
export type ReportState = 'working' | 'done' | 'blocked' | 'instruction';

/** 投稿元セッション。Report に写す (セッションが消えた後も名前が残るように)。 */
export interface ReportOrigin {
  cwd: string;
  kind: 'pty' | 'sdk';
  title: string;
}

export interface Report {
  id: number;
  /** 投稿元セッションの id。セッションが消えた後も残る。 */
  term: string;
  cwd: string;
  /** 投稿時点のセッション種別とタイトル。列追加前の行は '' */
  kind: 'pty' | 'sdk' | '';
  title: string;
  ts: number;
  state: ReportState;
  /** 本文 (列名は post_report 時代の名残) */
  done: string;
}

export type ReportInput = Omit<Report, 'id' | 'ts'>;

const COLUMNS = 'id, term, cwd, kind, title, ts, state, done';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export class TimelineStore {
  private opened: DatabaseSync | null = null;

  /** 遅延オープン: 生成しただけではファイルを作らない (index.ts を import するテストが
   *  実 ~/.prontella に timeline.db を作らないように)。 */
  constructor(private readonly file: string) {}

  private get db(): DatabaseSync {
    if (this.opened) return this.opened;
    const { file } = this;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.opened = new DatabaseSync(file);
    // next / decision / blocker は post_report 時代の列。既存 DB と同じ形を保つために残し、常に '' を書く
    this.opened.exec(`
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        term TEXT NOT NULL,
        cwd TEXT NOT NULL,
        ts INTEGER NOT NULL,
        state TEXT NOT NULL,
        done TEXT NOT NULL,
        next TEXT NOT NULL,
        decision TEXT NOT NULL,
        blocker TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reports_cwd_ts ON reports (cwd, ts);
    `);
    // 後から足した列。既存 DB を壊さないよう無ければ ADD COLUMN
    const columns = new Set((this.opened.prepare('PRAGMA table_info(reports)').all() as { name: string }[]).map((c) => c.name));
    const added: [string, string][] = [
      ['kind', "TEXT NOT NULL DEFAULT ''"],
      ['title', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [column, ddl] of added) {
      if (!columns.has(column)) this.opened.exec(`ALTER TABLE reports ADD COLUMN ${column} ${ddl}`);
    }
    return this.opened;
  }

  insert(input: ReportInput, now = Date.now()): Report {
    const result = this.db
      .prepare("INSERT INTO reports (term, cwd, kind, title, ts, state, done, next, decision, blocker) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', '')")
      .run(input.term, input.cwd, input.kind, input.title, now, input.state, input.done);
    return { id: Number(result.lastInsertRowid), ts: now, ...input };
  }

  /** 途中経過 (working) をターン最後の報告 (done) に格上げする。対象が無ければ null。 */
  markDone(id: number): Report | null {
    if (this.db.prepare("UPDATE reports SET state = 'done' WHERE id = ? AND state = 'working'").run(id).changes === 0) return null;
    return this.db.prepare(`SELECT ${COLUMNS} FROM reports WHERE id = ?`).get(id) as unknown as Report;
  }

  /** 新しい順。cwd を渡すとその worktree のタイムラインだけ。 */
  list(opts: { cwd?: string; limit?: number } = {}): Report[] {
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
    const rows = opts.cwd
      ? this.db.prepare(`SELECT ${COLUMNS} FROM reports WHERE cwd = ? ORDER BY ts DESC, id DESC LIMIT ?`).all(opts.cwd, limit)
      : this.db.prepare(`SELECT ${COLUMNS} FROM reports ORDER BY ts DESC, id DESC LIMIT ?`).all(limit);
    return rows as unknown as Report[];
  }

  close(): void {
    this.opened?.close();
    this.opened = null;
  }
}

/**
 * DB ファイルの場所。旧称 (times.db) のファイルが残っていれば timeline.db へ改名して引き継ぐ。
 * WAL の付随ファイル (-wal / -shm) も同じ名前で動かす (片方だけ残すと未反映の書き込みを失う)。
 */
export function timelineDbPath(configDir: string): string {
  const file = path.join(configDir, 'timeline.db');
  const legacy = path.join(configDir, 'times.db');
  if (!fs.existsSync(file) && fs.existsSync(legacy)) {
    for (const ext of ['-wal', '-shm', '']) {
      if (fs.existsSync(legacy + ext)) fs.renameSync(legacy + ext, file + ext);
    }
  }
  return file;
}
