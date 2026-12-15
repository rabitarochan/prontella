---
name: pj-release-cut
description: mori のデスクトップ版をリリースする手順 (週 1 回の安定版・緊急修正・開発版 beta の不調の切り分け)。前の公開済み安定版からのコミットログだけで利用者向けの英語のリリースノートを書き、版を決め、承認を取ってから npm version → push し、CI が作った下書きにノートを入れるまで。「リリースして」「安定版を出して」「今週のリリース」「リリースノートを書いて」「hotfix / 緊急修正を出して」「開発版 (beta) が届かない」「release.yml が落ちた」と言われたとき、npm version / git push --follow-tags / gh release / updateChannel / beta チャンネル / .npmrc の message に触るときに読む。
---

# pj-release-cut — リリースの切り方 (mori)

決定と理由は `docs/adr/0002-release-channels.md`。ここには手順と、手順を外したときに起きることだけを書く。

## 前提

- チャンネルは 2 つ。**beta** は main への push ごとに CI が作って即公開する (この skill の出番は不調のときだけ)。
  **stable** は週 1 回、下の手順で出す。
- **公開済みの最後の安定版** (`PREV`) は GitHub から引く:
  `gh release list --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[0].tagName'`。
  git のタグ一覧からは求めない — beta のタグ (`v0.4.0-beta.57`) と、公開しなかった下書きのタグ (v0.2.0 / v0.2.1) が混ざる。
- gh はこのマシンで認証済み。

## 手順: 週 1 回の安定版

1. **状態を確かめる**: `git status` が空で、`git fetch origin` の後 `main` と `origin/main` が一致すること。
   違えば止めてユーザーに聞く。npm version は汚れた作業ツリーで失敗する。未 push のコミットが残っていると、
   それが beta を一度も通らずに安定版に入る。
2. **材料を集める** (`PREV..origin/main`):
   - `git log --first-parent --format='%h %s' PREV..origin/main` — マージ単位の見出し
   - `git log --no-merges --format='--- %h %s%n%b' PREV..origin/main` — 本文。マージしたブランチの中も含む
   - `chore(release):` のコミットは飛ばす。
   - **接頭辞で捨てない**。`chore` / `refactor` / `style` にも利用者に見える変更がある (ADR 0002 の実測:
     製品名の変更、Node 24 の必須化、ボタンの削除、配色)。全部の本文を読み、迷ったら `git show --stat <hash>` で
     触ったのが `client/` `electron/` `server/` `bin/` か、`docs/` `.claude/` `.github/` だけかを見る。
3. **ノートを書く** (英語、利用者向け。テンプレートは下)。
   - 内部だけの変更 (CI、テスト、skill、ADR、見た目の変わらないリファクタリング) は載せない。コミットログに残っている。
   - 件名の `!` と `BREAKING CHANGE:` は必ず "Action required" に入れる。**印が無くても**、本文に「config.json に
     足す必要がある」「要件が上がった」「既定値が変わった」が読めたら入れる — 印は付け漏れることがある
     (origin ガードの `allowedHosts` は本文の括弧書きにしか無かった)。
   - 1 項目 1 行。利用者がすること・できるようになったことを書く。仕組みや計測値は書かない。
4. **版を決める**: 週次は `minor`。0.x のあいだは互換性が壊れる変更も minor。`patch` は緊急修正だけ
   (beta が「次の minor」の版を名乗るので、週次で patch を使うと beta の版より古い安定版になる)。
5. **事前チェック**: `npm run typecheck` と `npx vitest run`。全体の実行で時間切れが出たら、落ちたファイルだけを
   単独で実行し直して判断する (負荷で時間切れになるテストがある)。単独でも落ちるなら止める。
6. **承認を取る**: 版・ノート全文・チェックの結果を見せ、「v0.x.0 を出してよいか」を聞く。ここから先は GitHub に出る。
   ノートは scratchpad にファイルで置いておく。
7. `npm version minor` → `git push origin main --follow-tags`。
8. **CI を待つ**: `gh run list --workflow release.yml --branch v0.x.0 --limit 1 --json databaseId --jq '.[0].databaseId'`
   (タグの実行はタグ名が branch になる) → `gh run watch <id> --exit-status`。同時に走る main 側の実行は、
   beta ジョブが `chore(release):` で飛ばされて skipped になる。
9. `gh release edit v0.x.0 --notes-file <notes>`。`gh release view v0.x.0 --json isDraft,assets` で、下書きのままで
   `Mori-Setup-<v>.exe`・`.exe.blockmap`・`latest.yml` の 3 つが揃っていることを確かめる。
10. **公開は人が行う**: ユーザーに GitHub の画面で公開してもらう。ユーザーがその場で明示的に頼んだときだけ
    `gh release edit v0.x.0 --draft=false` を実行する — 公開した瞬間に全員のアプリへ配られ、取り消せない。
    公開後、`gh api repos/rabitarochan/prontella/releases/latest --jq .tag_name` が新しい版を指すことを確かめる。

## リリースノートのテンプレート

```markdown
## Action required
- Add `"allowedHosts": ["<name>"]` to `~/.mori/config.json` if you open Mori by a host name other than localhost.

## New
- ...

## Improved
- ...

## Fixed
- ...

**Full Changelog**: https://github.com/rabitarochan/prontella/compare/<PREV>...<NEW>
```

- 空の節は消す。
- 日本語の節は**まだ書かない** (2026-12-15 のユーザーの決定: 英語で書き、日本語は後から足す)。
- **初回** (公開済みの安定版が無い) は範囲を区切らない。Mori が何かを 2〜3 行と、主な機能の一覧にし、Full Changelog は省く。
  v0.2.0 / v0.2.1 の下書きは公開しない。初回の公開の後、消してよいかユーザーに聞く。

## 手順: 緊急修正 (安定版だけを直す)

1. `git switch -c hotfix/<新しい版> <安定版のタグ>` で切り、修正をコミットする。
2. 事前チェックと承認 (週次の 5〜6)。
3. `npm version patch` → `git push origin <新しいタグ>`。main は push しない。
4. CI を待ち、ノートを入れて公開を頼む (週次の 8〜10)。範囲は `<安定版のタグ>..<新しいタグ>`。
5. ブランチを main にマージする。main の package.json も x.y.1 になるが、beta は次の minor から版を作るので問題ない。

## 開発版 (beta) の不調

- **届かない**: アプリ側の `~/.mori/config.json` に `"updateChannel": "beta"` があるか。確認は起動時と 4 時間ごと。
  `gh release list` で最新の beta が Pre-release (Draft ではない) になっているか。
- **Set the beta version で落ちる**: main の package.json の version が `x.y.z` (prerelease なし) でない。
- **push したのに beta が出ない**: 件名が `chore(release):` のコミットは飛ばす仕様。続けて push したときは、
  待っている分を最新の 1 本にまとめる仕様 (concurrency)。

## 落とし穴

- `electron/updateChannel.js` の 2 点 (チャンネル名は `beta` 以外にしない、`allowDowngrade = false` は `channel` の
  代入の後) は `electron/updateChannel.test.js` が本物の electron-updater で守っている。electron-updater を上げたら
  このテストを必ず回す。独自名 `dev` だと開発版の利用者に安定版が届かず、`allowDowngrade` を戻し忘れると
  安定版の緊急修正へ開発版の利用者が戻される (どちらもテストで再現する)。
- `.npmrc` の `message` を変えない。`chore(release):` で始まらないと、安定版と同じ中身の beta が 1 本余分に出る。
- **beta のリリースに `beta.yml` が無く `latest.yml` があるのは正常**。electron-builder は GitHub 配信では版から
  channel を引き継がない。beta のアプリは `beta.yml` の 404 から `latest.yml` に落ちて読む。「直そう」として
  publish の channel を足すと、テスト (`electron/updateChannel.test.js` の偽の GitHub) と実物がずれる。
- **安定版のタグを push してから公開するまで、beta のアプリの更新確認は失敗する** (atom に下書きのタグが並び、
  その `latest.yml` が公開されていないため)。ログに出るだけで何も入れないが、下書きを何日も放置しない。

## 未検証 (確かめたら、この節から消す)

- 開発版のダウンロードと適用 (beta の設定のアプリが実際に入れ替わること) は実機で試していない。
  更新先の選択までは、本物の electron-updater を本物の GitHub に当てて確かめた (2026-12-15、v0.3.0-beta.3)。
