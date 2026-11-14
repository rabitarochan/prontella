import type { SessionInfo } from '../pty.js';

/**
 * タイムラインカードからの「次の指示」の送り先と、PTY に流す形。
 * キューは持たない (実行中なら呼び元が 409 を返す。積むのは設計 §7 のディスパッチャーの仕事)。
 */

/** idle のセッションだけが候補。複数なら最後に出力のあったもの。 */
export function pickTarget(sessions: SessionInfo[]): SessionInfo | null {
  const idle = sessions.filter((s) => s.status === 'idle');
  if (idle.length === 0) return null;
  return idle.reduce((a, b) => (b.lastOutputAt > a.lastOutputAt ? b : a));
}

/** PTY への入力。bracketed paste が on なら包む (複数行が改行ごとに送信されないため)。末尾の \r で送信。 */
export function promptBytes(text: string, bracketed: boolean): string {
  return (bracketed ? `\x1b[200~${text}\x1b[201~` : text) + '\r';
}
