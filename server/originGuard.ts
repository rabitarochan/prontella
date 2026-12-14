import net from 'node:net';

/**
 * ブラウザーで開いた別のサイトから Mori を操作させないための確認。
 *
 * Mori の API には認証が無く、/ws/term からターミナルへ入力できる。確認が無いと、
 * 悪意あるページが WebSocket で 127.0.0.1 へつなぐだけでこの PC でコマンドを実行できる
 * (WebSocket は CORS の対象外。2026-12-14 に Origin: https://evil.example で 101 を確認)。
 *
 * - Host: 名前で来たら localhost か allowedHosts だけ通す。IP アドレスは通す
 *   (DNS リバインディングは攻撃者のドメイン名で来るので、IP を通しても塞がる。LAN の IP で開く使い方も残る)
 * - Origin: 付いていたら Host と同じか allowedHosts のどれかだけ通す。付いていなければ通す
 *   (CLI・Claude Code のフック (axios、実測で Origin なし)・ブラウザーの同一オリジン GET)
 *
 * @param allowedHosts 小文字のホスト名 (config.json の "allowedHosts")
 * @returns 弾く理由。通すなら null
 */
export function rejectReason(
  host: string | undefined,
  origin: string | undefined,
  allowedHosts: readonly string[],
): string | null {
  const hostKey = host === undefined ? undefined : canonicalHost(host);
  if (hostKey === null) return `Host ${host}`;
  if (hostKey !== undefined) {
    const name = new URL(`http://${hostKey}`).hostname;
    if (name !== 'localhost' && net.isIP(name.replace(/^\[|\]$/g, '')) === 0 && !allowedHosts.includes(name)) {
      return `Host ${host}`;
    }
  }
  if (origin !== undefined) {
    let url: URL;
    try {
      url = new URL(origin); // "null" (サンドボックス iframe・file:) も投げるので弾かれる
    } catch {
      return `Origin ${origin}`;
    }
    if (url.host !== hostKey && !allowedHosts.includes(url.hostname)) return `Origin ${origin}`;
  }
  return null;
}

/** Host ヘッダーを小文字の host[:port] にする。URL が正規化を変えるもの (`a@b`、`0x7f.1` 等) は null */
function canonicalHost(host: string): string | null {
  const lower = host.toLowerCase();
  try {
    return new URL(`http://${lower}`).host === lower ? lower : null;
  } catch {
    return null;
  }
}

/** config.json の "allowedHosts"。文字列以外と空文字は無視する (空文字は file: の Origin を通してしまう) */
export function parseAllowedHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v !== '').map((v) => v.toLowerCase());
}
