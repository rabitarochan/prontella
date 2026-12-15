# 0002. 安定版と開発版の 2 チャンネルでのリリース

## Status
Accepted
2026-12-15

## Context
0001 で Electron デスクトップ版を GitHub Releases から自動更新で配るようにした。リリースは
`npm version` → タグの push → CI が下書きを作る → 人が公開、の 1 本だけで、v0.2.0 と v0.2.1 は
下書きのまま一度も公開していない。

変更の大半はエージェントが実装し、main にローカルでマージしている (PR は使っていない)。
望んでいるのは次の 2 点である。

- **週 1 回の安定版**: 1 週間分の変更をまとめて、利用者向けのリリースノート付きで出す。
- **開発版のチャンネル**: main に入った変更を、希望した利用者 (自分を含む) にすぐ届ける。

リリースノートの材料: CI の `--generate-notes` は PR から本文を作るため、比較リンクしか入らない。
一方、コミットの本文には利用者から見た変化と理由がすでに書かれている。ただし Conventional Commits の
接頭辞では「利用者に見える変更か」を判別できない (2026-12-15 に全 355 コミットで確認: `chore` に製品名の
変更と Node 24 の必須化、`refactor` にボタンの削除、`style` の 15 件はほぼ UI の見た目の変更)。
既存の利用者に作業が要る変更の印 (`!` / `BREAKING CHANGE:`) は、355 件中 1 件しか付いていなかった。

electron-updater 6.8.11 のチャンネルの扱い (ソースを読み、本物の `AppUpdater` + `GitHubProvider` に
偽の GitHub を当てて確認。`electron/updateChannel.test.js`):

- 安定版のアプリ (`allowPrerelease = false`) は GitHub の `/releases/latest` だけを見る。プレリリースは届かない
- `channel = 'beta'` + `allowPrerelease = true` のアプリは、新しい順のリリース一覧の先頭から beta と
  安定版のどちらかを取る。開発版の利用者にも安定版が届く
- **独自のチャンネル名 (`dev` 等) は不可**: その名前のリリースしか見ず、安定版が届かない。
  その名前のリリースが無いと更新の確認がエラーになる
- **`channel` を代入すると `allowDowngrade` が true になる**: そのままだと、開発版 (0.4.0-beta.2) の後に
  安定版の緊急修正 (0.3.1) を出したとき、開発版の利用者が 0.3.1 に戻される
- electron-builder (26.18) は GitHub 配信では版から channel を引き継がず、beta のリリースにも `latest.yml`
  しか付けない。beta のアプリは `beta.yml` の 404 から `latest.yml` に落ちて読むので、それで成り立つ
  (v0.3.0-beta.3 の公開後、本物の GitHub に対して確認)

検討した選択肢:

- **develop ブランチを作り、週 1 回 main へマージする**: main が「安定版の中身」になるが、エージェントの
  マージ先の切り替え、毎週の develop → main のマージ、緊急修正の develop への戻しマージが要る。
  「1 週間分を全部出す」なら、main からタグを切るのと同じ結果になる。
- **リリースノートを CHANGELOG.md や変更ごとの断片ファイルで管理する**: コミットと二重管理になり、
  worktree を並行に使う運用では CHANGELOG の未リリース欄がマージのたびに衝突する。
- **全変更をイシュー / PR にする**: ノートの材料としてはコミットで足りる。PR ごとのテストを回す CI もまだ無い。
- **開発版を 1 日 1 回作る**: 通知と CI の回数は減るが、main に入った変更がすぐ届かない。

## Decision
main 1 本とタグで 2 つのチャンネルを出す (`.github/workflows/release.yml`)。

- **開発版 (beta)**: main に push するたびに CI が `<次の minor>.0-beta.<実行番号>` (例: main の
  package.json が 0.3.0 なら 0.4.0-beta.57) をビルドし、GitHub のプレリリースとして人を介さず公開する。
  受け取るのは `~/.mori/config.json` に `"updateChannel": "beta"` を書いたアプリだけ。
- **安定版**: 週 1 回、main で `npm version minor` → `git push origin main --follow-tags`。CI が下書きを作り、
  リリースノートを入れ、人が公開する。版を上げるコミットの件名は `chore(release): v<version>`
  (`.npmrc`) で、beta ジョブはこのコミットを飛ばす。
- **緊急修正**: 安定版のタグからブランチを切り、`npm version patch` してタグだけを push する。
  修正は main にもマージする。
- **アプリ側** (`electron/updateChannel.js`): beta なら `channel = 'beta'`・`allowPrerelease = true`、
  それ以外は `channel = 'latest'`・`allowPrerelease = false`。どちらも `channel` の代入の後で
  `allowDowngrade = false` にする。設定は更新を確認するたび (起動時と 4 時間ごと) に読む。
- **リリースノート**: 前の公開済み安定版からのコミットログだけから、利用者向けに英語で書く
  (日本語は後から足す予定)。既存の利用者に作業が要る変更は、コミットの件名に `!`、本文に
  `BREAKING CHANGE: <利用者がすること>` を書く (CLAUDE.md)。手順は `.claude/skills/pj-release-cut`。

## Consequences
- main への push が、そのまま開発版の配信になる。push する前に、利用者 (自分を含む) に届いてよい状態か
  確かめる必要がある。安定版は従来どおり人が公開するまで届かない。
- 開発版から安定版に戻した利用者は、次の安定版が出るまで開発版のまま (最大 1 週間)。すぐ戻す
  (ダウングレード) ことは、開発版で設定や DB の形式が新しくなっていると壊れうるので許さない。
- 安定版は毎週 minor を上げ、patch は緊急修正だけに使う。0.x のあいだは互換性が壊れる変更も minor で出す。
- main の package.json の version は常に `x.y.z` (prerelease なし) でなければならない。beta ジョブが
  そこから版を計算する (崩れていればジョブが失敗する)。
- push のたびに約 234 MB のインストーラーを持つプレリリースと `v*-beta.*` のタグが GitHub に増える。
  古い beta を消す仕組みはまだ無い。ローカルで `git fetch --tags` すると beta のタグも取り込まれる。
- 開発版のビルドが続けて push されたときは、待っている分を最新の 1 本にまとめる (実行中のものは止めない)。
- GitHub 上の挙動は最初の開発版 v0.3.0-beta.3 (2026-12-15) で確かめた: `/releases/latest` はプレリリースを
  返さない、リリースの atom は新しい順、GITHUB_TOKEN で公開したリリースのタグは stable ジョブを起動しない。
  本物の electron-updater を本物の GitHub に当てると、beta の設定のアプリは 0.2.1 からも 0.3.0-beta.2 からも
  0.3.0-beta.3 を選んだ。ダウンロードと適用はまだ実機で試していない。
- atom には**下書きのままのリリースのタグも並ぶ**。安定版のタグを push してから公開するまでのあいだ、
  それより新しい beta が無ければ、beta のアプリの更新確認は下書きの `latest.yml` を読めずに失敗する
  (ログに出るだけで、何も入れない。公開すれば直る)。安定版のアプリは影響を受けない。
