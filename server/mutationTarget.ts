import fs from 'node:fs';
import { resolveGitCommonDir, resolveGitRoot } from './git.js';

/**
 * dir が属するリポジトリーの共通 git ディレクトリーを、実体のパス (大文字小文字・ジャンクションを
 * 解決した形) で返す。文字列で比べるので表記ゆれを残さない。git を起動しない。分からなければ null。
 */
export function canonicalCommonDir(dir: string): string | null {
  const root = resolveGitRoot(dir);
  const common = root ? resolveGitCommonDir(root) : null;
  if (!common) return null;
  try {
    return fs.realpathSync.native(common);
  } catch {
    return null;
  }
}

/** 変異リクエストが作業場所を渡すフィールド。git 操作は dir、ファイル操作は root、ターミナル等は cwd。 */
const LOCATION_FIELDS = ['dir', 'root', 'cwd'];

// ローカルの絶対パスだけを見る。この判定は各ルートの入力検証より先に走るので、UNC
// (\\host\share・//host/share) に fs で触ると、検証される前にネットワークへ出てしまう。
const isLocalAbsolute = (p: string) => (process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/'));

/**
 * 変異リクエスト (POST など) が触るリポジトリーの共通 git ディレクトリー (canonicalCommonDir の形)。
 * 場所を確定できなければ null — 呼び出し側は全 repo を無効化する (安全側)。
 */
export function mutationCommonDir(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  let target: string | null = null;
  for (const field of LOCATION_FIELDS) {
    const value = (body as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !isLocalAbsolute(value)) return null;
    const common = canonicalCommonDir(value);
    // 場所が 2 つあって別のリポジトリーを指すなら、どちらか一方には絞れない
    if (common === null || (target !== null && common !== target)) return null;
    target = common;
  }
  return target;
}
