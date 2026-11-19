---
name: pj-product-rename
description: >
  mori で製品名・機能名・識別子を全面的に改名するときの手順 (Claude Deck 3 → Prontella →
  Mori、分報 → Timeline で 3 回踏んだ)。出現箇所の分類 (利用者データに効くもの / package 名との
  照合 / 内部プロトコル / 表示 / 履歴)、改名前にユーザーへ聞く決定事項、BOM と改行を保つ一括置換、
  旧データの自動移行 (~/.<旧名> 設定ディレクトリー・localStorage 接頭辞・環境変数)、隔離ホームでの
  移行確認まで。「名前を変えたい」「改名」「rename」「リブランド」「パッケージ名を変える」
  「prontella を mori に」「接頭辞を変える」「環境変数名を変える」「設定ディレクトリー名」に
  触るとき、また npm の package 名と製品名を分けるときに読む。
---

# 製品名・識別子の全面改名

## Overview

単純な文字列置換では済まない。名前の一部は**利用者のデータの置き場所**(設定ディレクトリー・
localStorage キー・環境変数) と**ほかの名前との照合**(package 名) を兼ねていて、置換だけだと
「設定が消えたように見える」「バージョンが黙って null になる」が起きる。
出現箇所を分類し、要る箇所だけ移行コードを書き、隔離ホームで移行を実地確認する。

## Procedure

### 1. 棚卸しして分類する

`git grep -n -i -I <旧名>` で全件を出す (PowerShell ツールの PATH に `rg` は無い。Grep ツールは
gitignore を尊重するので `dist/` などは出ない — ビルド成果物は作り直せばよい)。
リポジトリーの外も見る: `~/.<旧名>/` の中身、自動メモリー、`~/.claude/settings.json`
(`allowedEnvVars` の有無)、OS の環境変数 (`[Environment]::GetEnvironmentVariables('User')`)。

各行を次の表に振り分ける。**分類ごとに扱いが違うので、置換の前に必ず表を作る。**

| 分類 | mori での実例 | 扱い |
|---|---|---|
| A. 利用者データに効く | `~/.<名>` (`server/config.ts` の `resolveConfigDir`)、localStorage / sessionStorage の接頭辞、環境変数 `<名>_*`、hook の `allowedEnvVars` と `${<名>_TERM}` (`server/hooks.ts`) | 改名 + 移行コード |
| A'. package 名との照合 | `package.json` の name、`package-lock.json` の 2 箇所、`server/metrics/index.ts` の `readPackageVersion` (`parsed.name === ...`)、README の `npx <pkg>` | **製品名ではなく package 名**にする |
| B. 内部プロトコル | LSP の `$/<名>/*`、DAP の `<名>/status`、`<名>-ext:` スキーム、`application/x-<名>-*` MIME、Monaco のコマンド ID、`X-<名>-*` ヘッダー | 置換のみ (クライアントとサーバーは同時に出荷する) |
| C. 表示 | `<title>`、Rail、i18n、ログの `[<名>]` 接頭辞、ランチャーのヘルプ | 置換 |
| D. ファイル名 | `bin/<名>.js`、`docs/<名>-*.md` | `git mv` |
| E. テスト・スクリプト | 一時ディレクトリー名、fixture のリポジトリー名 | 置換 |
| F. 文書・スキル | README、CLAUDE.md、docs、各 SKILL.md | 置換 (スキルのディレクトリー名は変えない — SkDD の不変条件) |
| 残す | 各スキルの `harvest.md` (追記専用)、もっと古い名前からの移行コード、過去データ (例: `mcp__prontella__post_report`)、リポジトリーのパス | 触らない |

### 2. 置換の前にユーザーへ決めてもらう

次の 5 点は答えによって作業が変わる。まとめて 1 回で聞く。

- **package 名と製品名を分けるか**: npm で取られていれば分ける (`mori` は取られていたので `mori-ade`)
- **bin 名**: package 名とは独立に決められる。単一 bin なら `npx <pkg>` はどちらでも動く
- **設定ディレクトリー・storage 接頭辞**: 製品名に揃えるか package 名に揃えるか
- **旧環境変数を読み続けるか**: 実機に設定が無ければ読まないほうが簡単
- **履歴の扱い**: これまでは `harvest.md` だけ残し、docs や RESULTS.md は書き換えてきた

GitHub のリポジトリー名とローカルのディレクトリー名は**別の作業にする**。Claude Code の
プロジェクトメモリーや設定がディレクトリーのパスに紐づいていて、変えると切れるため。

### 3. 一括置換 (BOM と改行を保つ)

大文字小文字を区別して 3 通り (`OLD`→`NEW`、`Old`→`New`、`old`→`new`) に置き換える。
`Set-Content` や `-replace` で書き戻すとエンコーディングや改行が変わるので、バイトで読んで BOM の有無を保つ:

```powershell
$files = git grep -l -i -I old | Where-Object { $_ -notmatch '(^|/)harvest\.md$' }
$noBom = New-Object Text.UTF8Encoding($false); $bom = New-Object Text.UTF8Encoding($true)
foreach ($f in $files) {
  $b = [IO.File]::ReadAllBytes($f); $has = $b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF
  $t = $noBom.GetString($b, ($has ? 3 : 0), $b.Length - ($has ? 3 : 0))
  $t = $t.Replace('OLD','NEW').Replace('Old','New').Replace('old','new')
  [IO.File]::WriteAllText((Resolve-Path $f), $t, ($has ? $bom : $noBom))
}
```

直後に `git grep -i <旧名>` で残りが「残す」分類だけであること、`git diff --numstat` で
ファイル全体が差分になっていないこと (改行コード化け) を確かめる。

### 4. 手で直す

- **A' を package 名に戻す。** 一括置換は全部を製品名にするので、照合箇所が黙って外れる。
  `readPackageVersion` が外れるとメトリクスの `version` が null になるだけで、エラーにはならない。
- **設定ディレクトリーの移行**: `server/config.ts` の `LEGACY_DIR_NAMES` の**先頭に**直前の名前を足す
  (新しい順に探して最初に見つかったものを rename する)。一括置換で直前の名前は消えているので、
  手で足し直す必要がある。`timeline.db` などはディレクトリーごと移るので個別の移行は要らない。
- **localStorage の移行**: `client/index.html` のインライン script の `prefixes` に `直前の名前.` / `直前の名前:`
  を足す。さらに古い名前の移行先も、一括置換で新しい名前を向くようになる (多段にしない)。
  置き場所がインライン script である理由は `pj-client-ui-state` の §16。
- `scripts/metrics/summarize.mjs` の `defaultMetricsDir` にも旧ディレクトリーの候補がある。

### 5. 検証する

node は pwsh の profile 経由でしか PATH に入らないので、`pwsh -NoLogo -Command "npm run typecheck; npx vitest run"` で走らせる。

1. typecheck・`vitest run`・`npm run build`・`npx playwright test`
2. **移行テストを mutation で確かめる**: `LEGACY_DIR_NAMES` から直前の名前を一時的に抜き、
   `config.test.ts` の移行テストが落ちることを見てから戻す
3. **隔離ホームで本番ビルドを起動する**: `USERPROFILE` / `HOME` を一時ディレクトリーに差し替え、
   偽の `~/.<旧名>/config.json` (目印の値入り) を置き、`node bin/<bin>.js --port 3897 --no-open`
   を `MORI_METRICS=dev` 付きで起動する。次を見る:
   - 起動ログに「設定ディレクトリーを … から … へ移行しました。」が出て、目印が新ディレクトリーで読める
   - `<title>` が新しい名前
   - `hook-settings.json` の環境変数名が新しい名前
   - `metrics/dev/*.jsonl` の先頭 `meta` 行の `version` が null でない (A' が効いている)
4. **localStorage の移行は node で確かめる**: `client/dist/index.html` から最初の `<script>` を抜き、
   偽の `localStorage` (Map で `length` / `key` / `getItem` / `setItem` / `removeItem`) と
   `window.matchMedia`・`document.documentElement` のスタブを渡して `vm.runInNewContext` で実行する。
   旧キーが移ること、新キーが既にあれば新キーを保つこと、移行後のキーでテーマが当たることを見る。
   実ブラウザーの検証エージェントより桁違いに安い。

### 6. 仕上げ

- 自動メモリーの本文を書き換え、改名の経緯 (package 名が違う理由・意図的に残した旧称) を 1 件残す
- ユーザーに伝える: **新しい版を初めて起動する前に、動いている旧版を止める。** Windows では
  `timeline.db` が開いたままだと rename に失敗し、旧ディレクトリーを使い続ける (データは消えないが移行もされない)

## Pitfalls & Warnings

- **hook の環境変数**: `allowedEnvVars` はユーザー設定と**交差**で効く。ユーザーの
  `~/.claude/settings.json` に `allowedEnvVars` があれば、新しい名前を足してもらう必要がある
  (`warnIfHooksBlocked` が起動時に警告する)。無ければ何もしなくてよい。
- **一括置換は移行コードの旧名も書き換える**: もっと古い名前 (`.claude-deck3` など) は残るが、
  直前の名前の移行は消える。手順 4 を飛ばすと、既存ユーザーの設定が「無い」ことになる。
- **PowerShell の here-string は `git commit -F -` の標準入力に流れない**: 引数として解釈され
  `pathspec did not match` になる。`git commit -m @'...'@` を使う。
- 一括置換の後に Edit ツールが「modified on disk」と出るのは想定どおり (置換スクリプトが書いた)。
