import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * 分報 (times) の永続ストア。SQLite (Node 組み込みの node:sqlite、依存追加なし)。
 * ファイルは ~/.prontella/times.db。テストは ':memory:' で開く。
 *
 * 1 行 = エージェントが MCP ツール post_report で投げた 1 件の分報。
 * 「判断待ち」は decision が空でない最新の分報から導く (別テーブルは持たない)。
 */

/** 'instruction' は人間が分報カラムから送った指示 (エージェントの post_report では投稿できない)。 */
export type ReportState = 'working' | 'done' | 'blocked' | 'instruction';

/** 投稿元セッション。postReport が Report に写す (セッションが消えた後も名前が残るように)。 */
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
  /** decision を人が「済」にした時刻。0 = 未処理 */
  resolvedAt: number;
  ts: number;
  state: ReportState;
  done: string;
  next: string;
  decision: string;
  blocker: string;
}

export type ReportInput = Omit<Report, 'id' | 'ts' | 'resolvedAt'>;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export class TimesStore {
  private opened: DatabaseSync | null = null;

  /** 遅延オープン: 生成しただけではファイルを作らない (index.ts を import するテストが
   *  実 ~/.prontella に times.db を作らないように)。 */
  constructor(private readonly file: string) {}

  private get db(): DatabaseSync {
    if (this.opened) return this.opened;
    const { file } = this;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.opened = new DatabaseSync(file);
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
    // 後から足した列。既存 DB (ステップ 1 以降のユーザー) を壊さないよう無ければ ADD COLUMN
    const columns = new Set((this.opened.prepare('PRAGMA table_info(reports)').all() as { name: string }[]).map((c) => c.name));
    const added: [string, string][] = [
      ['kind', "TEXT NOT NULL DEFAULT ''"],
      ['title', "TEXT NOT NULL DEFAULT ''"],
      ['resolvedAt', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [column, ddl] of added) {
      if (!columns.has(column)) this.opened.exec(`ALTER TABLE reports ADD COLUMN ${column} ${ddl}`);
    }
    return this.opened;
  }

  insert(input: ReportInput, now = Date.now()): Report {
    const result = this.db
      .prepare(
        'INSERT INTO reports (term, cwd, kind, title, ts, state, done, next, decision, blocker) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(input.term, input.cwd, input.kind, input.title, now, input.state, input.done, input.next, input.decision, input.blocker);
    return { id: Number(result.lastInsertRowid), ts: now, resolvedAt: 0, ...input };
  }

  /** decision を「済」にする。未知の id は null。既に済なら変更せずその行を返す (冪等)。 */
  resolve(id: number, now = Date.now()): { report: Report; changed: boolean } | null {
    const changed = this.db.prepare('UPDATE reports SET resolvedAt = ? WHERE id = ? AND resolvedAt = 0').run(now, id).changes > 0;
    const row = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as Report | undefined;
    return row ? { report: row, changed } : null;
  }

  /** 新しい順。cwd を渡すとその worktree の分報だけ。 */
  list(opts: { cwd?: string; limit?: number } = {}): Report[] {
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
    const rows = opts.cwd
      ? this.db.prepare('SELECT * FROM reports WHERE cwd = ? ORDER BY ts DESC, id DESC LIMIT ?').all(opts.cwd, limit)
      : this.db.prepare('SELECT * FROM reports ORDER BY ts DESC, id DESC LIMIT ?').all(limit);
    return rows as unknown as Report[];
  }

  close(): void {
    this.opened?.close();
    this.opened = null;
  }
}
