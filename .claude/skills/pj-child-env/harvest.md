# Harvest Log — pj-child-env

## 001: 子プロセス env を 2 系統に分け、OS 既定環境を再構成する

- date: 2026-08-28
- context: ターミナルパネルで開いた端末に `NODE_ENV=production` が設定されている、という
  ユーザー報告から。実測すると OS の User/Machine スコープにも PowerShell プロファイルにも
  `NODE_ENV` は無く、`bin/claude-deck.js` が自プロセスの `process.env` に `PORT`/`NODE_ENV` を
  書き、`server/pty.ts` が `{...process.env}` を PTY へ丸ごと渡していたのが原因だった。
  さらに調べると、漏れていたのはその 2 変数だけではなく、deck の起動元シェル由来の
  `NO_COLOR` / `GIT_EDITOR` / `CLAUDECODE` 等 44 個が混入していた。
  当初案は「起動前スナップショットを子 env の基準にする」だったが、ユーザーの
  「pty.ts にて、claude-deck を起動した際の env ではなく、新規に起動したターミナルの環境は
  作れないの?」という指摘で、起動元非依存の再構成へ設計を変更した。
- change: `server/childEnv.ts` を新設し唯一の env 構築点とする。内部ツールは
  `childEnv()` (起動前スナップショット)、ユーザーのコードが走る経路は `terminalEnv()`
  (Windows はレジストリー再構成 / POSIX はログインシェル取得) を使う。
  **却下した代替: deny-list で `NODE_ENV`/`PORT` を消す方式** — 全 5 分岐の真理値表を作った
  ところ 3 分岐で誤動作する(ユーザーが自分で export した `PORT=5000` や
  `NODE_ENV=development` まで消す)。同じ理由で「レジストリーに無い変数を全部引き継ぐ」も
  却下し、ログオンセッション変数は allowlist で列挙する。
  Why: deck が入れた値とユーザーが持っていた値は、値だけを見ても区別できない。
- supersedes: —
- result: 汚染 env から起動した実測で漏洩ゼロ / 必須変数と `CLAUDE_DECK_*` の到達 /
  日本語値のバイト一致 / `git` `node` `npm` `npx` `claude` の PATH 解決 /
  Agent SDK の 1 往復 / フォールバック動作 をすべて確認。`npm test` 567 件 green。
  POSIX 経路は実行環境が無く未検証のまま。

## 002: 再構成で失われた「能力」を env で取り返さない (決定則 + 落とし穴 + 検証 8)

- date: 2026-09-01
- context: ユーザーから「ターミナルで PowerShell の予測入力 (グレー文字の履歴補完) が
  出なくなった」と報告があり、直近の split 機能か env 対応のどちらかが疑われた。
  git で確認すると split は `pty.ts` / `childEnv.ts` を触っておらず、原因は 001 の
  env 対応 (6fc1612) の副作用だった。deck の Windows 既定シェルは初回コミット以来
  `powershell.exe` (5.1) で、5.1 同梱の PSReadLine は 2.0.0 = 予測入力が未実装。
  6fc1612 より前は PTY が deck の env を継承しており、deck を pwsh から起動していると
  `PSModulePath` の**先頭**に PS7 のモジュールパスが並ぶため、5.1 が PS7 同梱の
  PSReadLine 2.4.5 を拾って予測が効いていた。terminalEnv() が PSModulePath を
  レジストリーから再構成した結果その 3 本が落ち、2.0.0 に戻った。
  つまり「変数が漏れていないか」だけを見る検証項目 (001 で作った 1-7) では、
  **落ちたのが変数ではなく能力だったため素通りした**。
- change: 「再構成で失われた能力を env で取り返さない」決定則、PATH 系変数の順序に関する
  落とし穴、検証項目 8 (能力の同一性) を追加。Why = allowlist 再構成は変数を落とすだけでなく
  起動元シェル由来の機能を静かに消す。しかもその消え方は**症状 (予測が出ない) と原因
  (PSModulePath の 3 本) が 4 ホップ離れている**ので、変数一覧の突き合わせでは見つからない。
  How = ①素の端末を開いた状態と一致するかを先に測る ②一致していれば再構成は正しいので
  env は戻さず、能力を提供する側 (シェルの選択) を直す ③一致していなければ allowlist の不足。
  実際に `defaultShell()` を pwsh 優先へ変更して解決した (f1ac369)。
  **代替案「PSModulePath を allowlist / 継承に戻す」は退けた** — 素の powershell.exe を
  開いても再構成後と同じ 3 本になるので再構成は正しく、戻すと「deck をどの端末から起動しても
  中身が変わらない」という 001 の前提そのものが壊れる。症状は消えるが原因は直らない。
  **代替案「5.1 のまま新しい PSReadLine を入れてもらう」も退けた (既定としては)** —
  ユーザー側の環境構築に依存し、他の環境では再発する。README には回避策として残した。
- supersedes: —
- result: deck の PTY で対話状態を実測した真理値表で確認: 変更前相当 (5.1 + 2.4.5 =
  PredictionSource:History) → 修正前 (5.1 + 2.0.0 = パラメーター自体が無い) → 修正後
  (pwsh 7.6.5 + 2.4.5 = HistoryAndPlugin/InlineView)。`CLAUDE_DECK_SHELL` による
  opt-out と、解決できない値での警告つきフォールバックも実測。

## 003: Windows で `.cmd` / `.bat` は spawn できない — ラッパーの実体まで降りる (決定則 + 手順 4)

- date: 2026-09-07
- context: VS Code をタイルに埋め込む作業と、その後に採ったネイティブ起動ボタンの実装で、
  **同じ壁を 2 回踏んだ**。①VSCodium の `bin/codium-server.cmd` を spawn しようとして失敗
  ②`PATH` から解決した `code.cmd` を spawn しようとして失敗。どちらも `spawn EINVAL` で、
  PATH 解決自体は成功しているのに落ちるため、最初は「PATH に無い」と誤読した。
  既存スキルは `windowsExecutableCandidates()` による PATH/PATHEXT 走査までは扱っていたが、
  **解決した先が `.cmd` だったときにどうするか**が空白だった。
- change: 決定則「Windows で `.cmd` / `.bat` は spawn できない」を追加し、
  「新しい spawn を足すときの手順」に拡張子の確認 (手順 4) を挿入。
  Why = Node は CVE-2024-27980 対策以降 `shell` 無しでの `.cmd` / `.bat` 起動を拒否する。
  エラーが `ENOENT` ではなく `EINVAL` なので切り分けが PATH へ逸れる。
  How = `.cmd` が起動している実体まで自分で降りる。①隣接する `.exe` を候補名で試し、
  **見つからなければ元の値に戻す** (`nativeAppFor()`) ②確実を期すなら `.cmd` の中身を読む
  (`codium-server.cmd` は同梱 `node.exe` + `out/server-main.js` の薄いラッパーだったので
  そちらを直接叩く形にし、ユーザーの Node への依存も外れた)。
  **代替案「`shell: true` を付ける」は退けた** — cmd.exe に渡す文字列になるので
  空白入りパス (`C:\Program Files\...`) やブランチ名の記号がクォート事故に化け、
  引数インジェクションの入口を自分で開くことになる (`pj-git-route` の防壁と同じ理由)。
  **代替案「`.cmd` のまま PATHEXT の優先順を変えて `.exe` を先に引かせる」も退けた** —
  `code` は `.exe` を PATH 上に置かない (実体は `<root>/Code.exe` で bin には無い) ため、
  走査順をいじっても当たらない。配置の知識で解決するしかない。
- supersedes: —
- result: ネイティブ起動は実測でウィンドウが目的のフォルダーで開くことを確認 (main にマージ済み、
  `server/editorLaunch.ts`)。VSCodium 側も `node.exe` 直叩きでサーバー起動に成功
  (`feat/vscode-tile`)。**検証を「エラーが出ない」にしない**ことも同時に記録した —
  GUI の fire-and-forget 起動は `child.on('error', () => {})` で握り潰すのが定石なので、
  EINVAL は画面にもログにも出ないまま「押しても何も起きない」になる。

## 004: 「存在しない」を `existsSync` / `statSync` で決めない (決定則 + 手順 5 + 検証 5)

- date: 2026-09-14
- context: ユーザーが PC を移行したところ、ターミナルが PowerShell 7 ではなく 5.1 で
  起動するようになった、という報告から。002 で `defaultShell()` を pwsh 優先にした対処が、
  **新 PC で pwsh の入れ方が MSI から Store (MSIX) に変わったことで無効化されていた**。
  新 PC の pwsh は `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` という
  App Execution Alias でしか PATH に載らず、`findWindowsExecutable()` の
  `fs.statSync(...).isFile()` が EACCES で落ちて null → 仕様どおり `powershell.exe` へ
  フォールバックしていた。エラーも警告も出ないので、症状は「機能が黙って劣化する」形。
  `where.exe pwsh` も `Get-Command pwsh` も見つけるため、shell 側で切り分けると
  **偽 PASS になる**(deck のコードで測って初めて分岐が見える)。
- change: 決定則「『存在しない』を `existsSync` / `statSync` で決めない (Store 版アプリ)」を
  追加し、「新しい spawn を足すときの手順」に存在判定の確認 (手順 5) を挿入、検証 5 に
  「`where.exe` が見つけることは deck が見つけることの証明にならない」を追記。
  Why = MSIX の alias は `IO_REPARSE_TAG_APPEXECLINK` の reparse point で、Node の stat は
  これを追えず **EACCES**(`ENOENT` ではない)、`existsSync` は false を返す。一方
  `CreateProcess` は解決できるので、**起動できるのに存在判定だけが落ちる**という
  非対称が生まれる。003 (`.cmd` の EINVAL) と同族で、どちらも「PATH 解決の失敗」に見えて違う。
  How = stat が通らない候補を `lstatSync().isSymbolicLink()` で拾って採用する
  (`pty.ts` の `isWindowsExecutable()`)。判定関数は 1 つに寄せる — PATH 走査と
  絶対パス指定 (`PRONTELLA_SHELL`) に別々の判定を書いていたため、後者も同じ理由で
  Store 版を弾いており、片方だけ直すと「明示指定しても効かない」が残るところだった。
  **代替案「ユーザーに MSI 版 pwsh を入れてもらう / PRONTELLA_SHELL で回避してもらう」は
  退けた** — 002 で「ユーザー側の環境構築に依存する対処は他の環境で再発する」として
  同じ形の案を退けており、しかも今回は PRONTELLA_SHELL 経路自体が壊れていた。
- supersedes: —
- result: 実測の真理値表で確認 (Node 24 / Windows 11): `statSync` → EACCES /
  `existsSync` → false / `lstatSync` → symlink 85 bytes / node-pty で alias を spawn →
  `$PSVersionTable.PSVersion` = 7.6.6。実 env で修正前後を比較し
  `NOT FOUND -> powershell.exe` → `...\WindowsApps\pwsh.exe` になることを確認。
  typecheck と `childEnv.test.ts` (19 件) green。修正は f29c619。
  **alias を再現するユニットテストは入れていない** — 実体が環境依存で、
  Windows でのシンボリックリンク作成にも権限が要るため。

## 005: profile 由来の PATH は「シェルを通らない経路」に届かない — 直す場所は OS の User PATH か設定 (落とし穴 + 検証 7)

- date: 2026-11-04
- context: ユーザーから「ターミナルパネルと Agent パネルで、mise の Node.js (グローバル 26 系) が
  見えているか」の調査依頼。実測: Machine/User レジストリー PATH には node も mise も無く、mise は
  pwsh プロファイルの `mise activate pwsh` だけで PATH を足していた。PTY は pwsh がプロファイルを
  読むので見える (リポジトリー内 24.21.0 / ホーム 26.8.2)。一方 Agent SDK セッション内のシェルツールは
  **Claude Code 2.1.318 では Bash ではなく PowerShell で、プロファイル無しで動く**ため
  `node: 認識されません`。002 の dotnet (`DOTNET_ROOT` が profile 由来で言語サーバーに届かない)
  と同型で、今回は node と「SDK セッション内のシェルツール」という新しい経路で再発した。
- change: 落とし穴の mise 項を「profile 由来の PATH / 環境変数は、シェルを通らない経路
  (言語サーバー・Agent SDK セッション内のシェルツール) に一切届かない」に一般化し、
  切り分け手順 (tsx から `terminalEnv()` を直接叩き `where.exe` と `pwsh -NoProfile` で測る) と
  直し方の順序を追加。Why = 002 の決定則どおり継承 env へは戻さない。mise の場合は
  **shims ディレクトリーを OS の User PATH に足す**のが最小 — shim は呼ばれるたびに cwd の
  mise.toml を読むのでディレクトリーごとの版が保たれ、`mise activate` 自身も shims を PATH に
  入れているので併用しても解決順は変わらない (実測)。shims で届かないもの (`[env]` セクション) は
  dotnet と同じく設定項目で重ねる。How = 検証 7 (Agent SDK) に「そのセッションのシェルツールで
  `node --version` が引けること」を足した。**代替案「prontella が `mise env` を cwd ごとに実行して
  重ねる」は退けた** — mise 固有のコードになり、volta / nvm / fnm 利用者で同じ穴が別の形で開く。
- supersedes: —
- result: ユーザーが User PATH に `%LOCALAPPDATA%\mise\shims` を追加して prontella を再起動。
  `terminalEnv()` 経由の `where.exe node` が shims に解決し、実 SDK セッションの PowerShell ツールで
  `node --version` = v24.21.0 (リポジトリー内)、`npm` / `npx` も shims 経由で解決することを実測。
  ターミナル側は activate の実体ディレクトリーが shims より前に残り、挙動は変わらず。
