# Harvest Log — pj-release-cut

## 001: 安定版 (週 1 回) と開発版 (main への push ごと) の 2 チャンネルで、ノートはコミットログから書く

- date: 2026-12-15
- context: ユーザーが「週 1 回の安定版と、エージェントの変更がすぐ届く開発版のチャンネルを持ちたい。
  リリースノートの作成も任せたい」と相談。develop ブランチ案、ノートの管理方法、electron-updater で
  チャンネルを分けられるか、利用者も開発版を選べるかが論点になった。ユーザーの決定: 開発版は main に
  入るたびにビルド、ノートは英語 (日本語は後から)、利用者向け、初回の進め方は任せる。実装時点でユーザーは
  GitHub に触れない状況だったため、ドキュメントとビルド定義の整備までで、リリースは実行していない。
- change: Why — ノートの材料はコミットの本文に揃っており、CHANGELOG や PR を足すと二重管理と衝突が増える。
  ただし接頭辞では利用者に見える変更を判別できず (全 355 コミットで実測)、作業が要る変更の印も付け漏れる
  ので、全コミットの本文を読む手順と `BREAKING CHANGE:` の決まり (CLAUDE.md) を置いた。electron-updater
  6.8.11 は独自のチャンネル名だと安定版を届けず、`channel` の代入で `allowDowngrade` を true にするので、
  名前を `beta` にし `allowDowngrade = false` を後から入れた。develop ブランチは「1 週間分を全部出す」なら
  main からタグを切るのと同じ結果で、マージ作業だけが増えるため採らなかった。
  How — 週次は `npm version minor` (件名は `.npmrc` で `chore(release):`、beta ジョブがそれを飛ばす) →
  承認 → push → CI の下書きに `gh release edit --notes-file` → 公開は人。緊急修正は安定版のタグから切って patch。
  **却下した代替**: develop ブランチ、CHANGELOG.md / 断片ファイル、全変更のイシュー / PR 化、
  独自チャンネル名 `dev`、開発版の 1 日 1 回ビルド (ユーザーが push ごとを選択)。
- supersedes: —
- result: `electron/updateChannel.test.js` (本物の AppUpdater + GitHubProvider + 偽の GitHub、9 ケース) が通過。
  `allowDowngrade = false` を消すと 2 件、チャンネル名を `dev` にすると 4 件落ちることを確認。release.yml は
  YAML として読めること、beta の版の計算 (0.2.1 → 0.3.0-beta.N) と `.npmrc` の message が効くことをローカルで確認。
  CI と GitHub 上での動作は未検証 (最初のリリースで確かめる)。
