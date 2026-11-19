/**
 * Claude Code の会話 (セッション) の ID か。
 *
 * この ID は `claude --resume <id>` として**シェルのコマンドラインに埋め込む**ので、形を UUID に
 * 固定する (16 進とハイフンだけ = 引用符・空白・`;` `&` `|` `$` を構造上含められない)。
 * typeof を先に見るのは、配列ボディ (`["a","b"]` → `"a,b"`) のような化けを通さないため。
 */
const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeSessionId(value: unknown): value is string {
  return typeof value === 'string' && CLAUDE_SESSION_ID_RE.test(value);
}
