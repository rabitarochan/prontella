// 更新チャンネル (docs/adr/0002-release-channels.md)。~/.mori/config.json の "updateChannel": "beta" で
// 開発版 (main に入るたびに出る x.y.0-beta.N) も受け取る。それ以外は週 1 回の安定版だけ。

/**
 * config.json の中身から更新チャンネルを決め、electron-updater の autoUpdater に設定する。
 * @param {{ channel: string | null; allowPrerelease: boolean; allowDowngrade: boolean }} updater
 * @param {string | null} configText config.json の中身。読めなければ null (= 安定版)
 */
export function applyUpdateChannel(updater, configText) {
  let beta = false;
  try {
    beta = JSON.parse(configText ?? 'null')?.updateChannel === 'beta';
  } catch {
    // 壊れた config.json は安定版として扱う。更新の確認そのものは止めない
  }
  // 名前は beta でなければならない: 独自名 (dev 等) だと GitHub 配信では安定版が届かない
  updater.channel = beta ? 'beta' : 'latest';
  updater.allowPrerelease = beta;
  // channel の代入で electron-updater が true にするので、その後で戻す。残すと、開発版の後に出した
  // 安定版の緊急修正 (0.3.1 < 0.4.0-beta.N) へ開発版の利用者が戻される
  updater.allowDowngrade = false;
}
