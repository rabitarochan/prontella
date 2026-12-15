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

## 002: 最初の beta (v0.3.0-beta.3) の公開で、GitHub 側の想定を実測に置き換える

- date: 2026-12-15
- context: 001 の push で beta ジョブが初めて動き、2 分 12 秒で成功した。公開された beta を調べると、
  想定していた `beta.yml` ではなく `latest.yml` が付いていた。また atom には下書きのままの v0.2.1 / v0.2.0 の
  タグが並んでいた。
- change: Why — electron-builder は GitHub 配信では版から channel を引き継がない (PublishManager は generic
  配信でだけ引き継ぐ)。electron-updater は beta のとき `beta.yml` の 404 から `latest.yml` に落ちるので、
  機能としては成り立つ。偽の GitHub が実物と違う形で答えていたため、テストを実物の形に直した。
  How — 「beta に `latest.yml` しか無いのは正常」と「安定版の下書きのあいだ beta の更新確認は失敗する」を
  落とし穴に足し、確かめ終えた GitHub の挙動を未検証の節から消した。
- supersedes: 001 の result のうち「CI と GitHub 上での動作は未検証」
- result: 本物の electron-updater を本物の GitHub に当て、beta の設定のアプリが 0.2.1 からも 0.3.0-beta.2 からも
  0.3.0-beta.3 (正しいインストーラーの URL) を選ぶことを確認。`/releases/latest` はプレリリースを返さず、
  GITHUB_TOKEN で作られたタグは stable ジョブを起動しなかった。直したテストは 10 件通過し、`allowDowngrade`
  の行を消すと 2 件、チャンネル名を `dev` にすると 5 件落ちる。

## 003: 「どの版で何を確かめたか」を SKILL.md と ADR に書かない

- date: 2026-12-15
- context: beta の更新を実機で確かめた後に未検証の節を直したところ、ユーザーが「版を更新した後に文書を直すと、
  文書の更新のタイミングがおかしくならないか」と指摘した。
- change: Why — 確かめた結果はリリースの後にしか書けないので、文書は必ず後追いになる。しかも main への push は
  beta の配信なので、結果を書き足すたびにアプリの中身が同じ beta が出る。
  How — SKILL.md の未検証の節と、ADR 0002 の確認の記録を消した。確かめたかどうかはローカルで管理する
  (ユーザーの決定)。結果も含めて文書を残したいときは、別ブランチで開発と動作確認まで済ませ、文書ごと main に入れる。
  ADR には、この構成が頼っている GitHub の挙動だけを残した。
- supersedes: 002 の How のうち「確かめ終えた挙動を未検証の節から消す」(節そのものを無くした)
- result: 手順書と ADR を直すのは、手順か決定が変わるときだけになる。リリースの手順は変えていない。
