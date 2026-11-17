// 実ブラウザーで確かめる回帰テスト (npm run test:e2e)。
//
// 単体テスト (vitest) では測れないもの — キーボードの入力先、ドラッグ、画面を作り直した
// あとに何が残るか — を、操作の手順として固定する。サーバーは e2e/serve.mjs が使い捨ての
// ホームと別ポートで起動するので、常用中のインスタンスと設定には触れない。

import { defineConfig } from '@playwright/test';
import { APP, PORT } from './e2e/env';

export default defineConfig({
  testDir: './e2e',
  // サーバーとセッション (PTY) を全テストで共有するので、並列にしない
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: APP,
    // 入っている Chrome を使う (ブラウザーを別にダウンロードしない)
    channel: 'chrome',
    viewport: { width: 1600, height: 900 },
    // 画面の文言でボタンを選ぶ箇所があるので、言語を固定する (既定は navigator.language)
    locale: 'ja-JP',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `"${process.execPath}" e2e/serve.mjs`,
    url: `${APP}/api/settings`,
    env: { E2E_PORT: String(PORT) },
    // 前の実行のサーバーが残っていたら使い回さず、失敗させる (古いビルドを測らないため)
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
