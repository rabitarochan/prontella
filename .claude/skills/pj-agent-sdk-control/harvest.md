# Harvest Log — pj-agent-sdk-control

## 001: control request を「常駐 1 本 + 縮退 + 型どおりの読み出し」で使う

- date: 2026-08-30
- context: ターミナルタイルのヘッダーに Claude のプラン使用量 (5 時間枠 / 週枠 / モデル別枠) を
  出す機能を実装した。deck には既に hook 経由のエージェント状態検知 ([[pj-agent-status-detect]])
  があるが、使用量は「エージェントが今何をしているか」ではなくアカウント側のデータで、hook では
  取れない。調べると Agent SDK の `Query` に
  `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` があり、`agentSession.ts` が
  `supportedCommands()` / `supportedModels()` を入力前に投げているのと同じ control request 経路で
  引けることが分かった。実際に叩いてみて、型定義とドキュメントからは分からない事実が 3 つ出た:
  (1) プロンプトを 1 通も送らずに呼べる (トークン消費なし) が、CLI 起動のため初回 14.2 秒・
  2 回目以降 2.8 / 1.9 秒 (2) 実ペイロードに `sdk.d.ts` に無いコードネーム鍵が 10 個以上混ざる
  (3) `model_scoped[].resets_at` のように「枠はあるが値が null」の 2 段階 null がある。
  さらに実装後の UI 検証で、タイル分割のたびに余分な fetch が飛ぶ (共有ポーリングの参照カウントが
  ポータル差し替えで往復する) ことを実測して直した — この客側の知見は [[pj-client-ui-state]] §15 へ。
- change: 新規スキルとして起こした。Why = control request は hook と向きも前提も違う別経路で、
  「生きている Query が 1 つ要る」という制約が寿命設計をすべて決める。初回 14 秒という実測が
  「常駐 1 本 + TTL + single-flight」を強制し、EXPERIMENTAL という API 名が「1 ファイルに閉じて
  失敗を機能なしへ畳む」を強制する。How = §1 Query の寿命、§2 3 種の失敗を `available:false` へ
  縮退 (200 で返し 500 にしない)、§3 型にある鍵だけ読む、§4 env は `terminalEnv()`、
  §5 実資格情報が要る機能はサーバー層 (tsx 直叩き) とクライアント層 (実ペイロードを注入した
  隔離環境) に検証を割る。
  **代替案「既存の [[pj-agent-status-detect]] を拡張する」は退けた** — あちらの description は
  hook / SubagentStart / hook-settings.json をトリガー語にしており、control request を混ぜると
  トリガー精度が落ちる。加えて両者は判断が逆向きで (hook = 実ペイロードが正、SDK = 型が正)、
  1 枚に同居させると読み手が規則を取り違える。
  **代替案「`server/usage.ts` の先頭コメントで足りる」も退けた** — Why はそこに書いてあるが、
  次に control request を使う別機能を書くときにそのファイルへは辿り着けない。
  **代替案「毎回 query を spawn して使い捨てる」は実装段階で退けた** — 常駐メモリはゼロになるが
  毎回 14 秒かかり、更新間隔を 5 分まで延ばす必要が出て表示の意味が薄れる (ユーザー確認済み)。
- supersedes: —
- result: `server/usage.ts` として実装し、実資格情報で `subscription_type: "max"` /
  5 時間枠 3% / 週枠 5% / `model_scoped: [{ displayName: "Fable", utilization: 0,
  resetsAt: null }]` を取得。2 回目は同一オブジェクトが 0ms で返り TTL キャッシュも確認。
  隔離ホーム (資格情報なし) では `available:false` で 200 が返り、UI にバーが出ないことを実測。
  クライアント側は実ペイロードを注入して描画と共有ポーリングを検証し、タイル 3 枚・バー 3 個で
  fetch 1 回に収まった。

## 002: スコープを「Query の options (hooks / mcpServers / canUseTool)」まで広げる (§6 + §5 追記)

- date: 2026-11-04
- context: 分報 (times) 機能で、PTY と同じ post_report ツールとルール注入を SDK チャットセッションにも
  載せ (221e9de)、続けて許可要求 / AskUserQuestion を分報カラムから答えられるようにした (1404b6a)。
  実 SDK で測って初めて分かった型が 4 つ出た: (1) `options.hooks` の SessionStart は SDK セッションで
  発火しない (2 回測定)。UserPromptSubmit の `additionalContext` と `systemPrompt: {preset, append}`
  は届く (2) `allowedTools` にツールを書くと SDK が毎セッション `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`
  警告を出す。`canUseTool` の入口で `{behavior:'allow'}` を返せば警告なしで同じ効果
  (3) `createSdkMcpServer` は `alwaysLoad: true` を付けないとツールが載らないことがある
  (4) `canUseTool` で止まっている要求は `pending` を `SessionInfo` に写すだけでグローバル配信でき、
  回答は WS 経路と同じ `resolvePermission` に流せる。加えて §5 の検証手順に、`AgentSessionManager` を
  tsx から直接起こすときの 2 つの罠 (偽 WebSocket に `close()` が要る / 実 `agent-sessions` に
  一時レコードが書かれ kill で消える) が出た。
- change: §6「Query の options で測った型」を追加し、description に hooks / mcpServers /
  createSdkMcpServer / canUseTool / UserPromptSubmit を足した。§5 に `AgentSessionManager` 直叩きの
  注意を追記。Why = これらは control request ではないが、収録基準「型定義を読んだだけでは分からず
  叩いて初めて分かった型」をそのまま満たし、SDK を扱うときの判断 (ルールはどこに注入するか、
  許可はどこで出すか) を変える。**代替案「新規 pj-times-* スキルに置く」は退けた** — 分報固有の
  知見 (投稿頻度を決めるプロンプトの書き方等) はまだ測り切れておらず、SDK の型だけを切り出すと
  このスキルと二重になる。**代替案「[[pj-agent-status-detect]] に置く」も退けた** — あちらは
  HTTP hook (PTY) が主題で、SDK の in-process hook は発火条件が違う (SessionStart が出ない)。
- supersedes: —
- result: `vt/times-01/sdk-probe.ts` / `sdk-probe2.ts` / `sdk-probe3.ts` で実測。probe3 では
  AskUserQuestion の要求が `/ws/events` の session ペイロードに `requests` として載り
  (遷移 idle→busy→waiting+req→busy→idle)、`resolveById` の回答で「選択: B」が返り、
  kill 後の `agent-sessions` に残骸なし。

## 003: リモートコントロール (非公開 control request) を §7 に追加

- context: 2026-11-11。VS Code 拡張 (2.1.322) の extension.js を読み、拡張が PTY ではなく同梱の
  Agent SDK (stream-json) で CLI を動かし、リモートコントロールを `remote_control` 制御リクエストで
  入れていると分かった。ユーザーの指示で SDK チャットに同じ切替を実装し、SDK を 0.3.322 に上げた。
- change: §7 を追加。`enableRemoteControl` は型定義に無いので §2 の縮退規律 (メソッド不在と例外を
  同じ「使えない」に畳む) で扱う。Why = 型に無い API を直接呼ぶ判断は §3「型が正」と衝突するので、
  例外として明記し、未測定の範囲 (リモート発の指示の表示、許可回答の優先) を残す。
- supersedes: —
- result: 単体プローブ (プロンプト無し) で 0.3.261 / 0.3.322 とも session_url が返り bridge_state が
  ready→connected。稼働中の 3711 で SDK チャットのモデルメニューから on → リンク表示 → off → 消える
  ことを確認。typecheck 通過、1141 テスト通過。

## 004: リモート発の指示を表示するため --replay-user-messages を入れる (§7 追記)

- context: 2026-11-11。003 の実装をユーザーが実機で試し、スマホから送った指示が SDK チャットに
  出ず、回答だけ出ると報告した。拡張のコードを見直すと `replay-user-messages` を extraArgs で渡していた。
- change: §7 に「既定では流れない / 付けると自分の指示も同じ uuid で戻る / resume では流れ直さない」を
  追記し、未測定の一覧を更新。判別は「自分が付けた uuid か」で行う。Why = 自分の分岐は実測できたが
  リモート発の分岐は手元で再現できないため、`isReplay` や `origin` に頼らず、測れた側 (自分の uuid) の
  否定で組んだ。`<` 始まりを捨てるのは注入文への保険で、実ペイロードを測ったら置き換える。
- supersedes: 003 の「未測定: リモートから届いた指示が SDK ストリームにどの形で流れるか」
- result: 単体プローブで自分の指示が sameUuid=true / isReplay:true で戻ること、resume で user が
  0 件であることを確認。稼働中の 3711 で指示 1 通 → user イベント 1 件 (二重表示なし)。
  typecheck 通過、1141 テスト通過。リモート発の指示が表示されるかはユーザーの実機確認待ち。

## 005: 思考の要約を受け取る (thinking-display) を §6 に追加

- context: 2026-11-11。pj-agent-status-detect の harvest 010 と同じ調査。SDK チャットの記録でも
  思考ブロックがほぼ空だった。
- change: §6 に 1 項目追加。Why = 型定義には display があるが、既定が「省略」であることは叩くまで
  分からなかった。thinking の種別を固定しないよう extraArgs で渡す (モデルごとの既定を変えないため)。
- supersedes: —
- result: 単体プローブで既定 0 字 / 要約指定 79 字・219 字。稼働中の 3711 で SDK チャットの thinking
  イベントが 525 字 / 226 字。thinking の off → on 切替後も要約が続くかは未測定。

## 006: 最初のターンより前に model / effort / 許可モードを配る (§8) + トークンなしの検証手段 (§5) + 自動有効化 (§7)

- date: 2026-11-16
- context: feat/agent-panel。ユーザー要望「Default (recommended) では何で動いているか分からない」
  「effort を常に表示」「モードの既定を自動に」「リモートコントロールを最初から有効に」。
  `system/init` は最初のターンまで来ないので、それまで model / effort / モードが null だった。
- change: §8 を新設、§5 と §7 に 1 項目ずつ追加。
  Why(§8) = 型定義には `get_settings` の request 型しか無く、メソッドが実行時にあること・
  `applied` の形・プロンプト無しで呼べること・`setModel` 後に追従することは、叩くまで分からなかった。
  許可モードの初期値は `initializationResult().current_permission_mode` で測れたが、これは型に無い
  鍵なので製品では読まず (§3)、頼んだ値を初期表示にして型つきの `system/init` / `system/status` で
  正す形にした。'default' 行と名前つきの行が同じ `resolvedModel` を持つことも実ペイロードで分かった。
  Why(§5) = 「指示を送ったときの経路」を実ターンなしで測る手段が無かった。`/usage` を指示として
  送るとモデルを呼ばずにターンが回る。
  **退けた案 (§7)**: リモートコントロールを「最初の指示で有効にする」。履歴の記録 (一度も指示して
  いないセッションは残さない) と揃える狙いで実装し、実測もした (作成後 7 秒 off / 最初の指示の
  765ms 後に on / 指示そのものは通常どおり処理 / 手動で off にしたものは on に戻さない) が、
  まだ指示していないタブへスマホから最初の指示を送る使い方が失われるため、ユーザーの判断で
  作成時の有効化へ戻した (コミット b8084bf → 537ecd8)。
- supersedes: — (003 の手動切替は残る。作成時の自動有効化を足した)
- result: 実資格情報のプローブ (プロンプト無し) で、作成 +2.3 秒に model / effort / modelChoice、
  +3.0 秒に remoteUrl。`setModel('sonnet')` で effort xhigh → medium、SDK 直叩きの
  `setPermissionMode` が `system/status` 経由で meta に反映。隔離ブラウザーで「Default (Opus)」+
  medium と「自動」の表示、資格情報なしで自動有効化が失敗しても会話にエラー行が出ないことを確認。
  **未測定**: 実ターン後の modelChoice の追従、auto モードが使えないアカウント、スマホ側の見え方。

## 007: 会話の圧縮をストリームのメッセージで追う (§9)

- date: 2026-11-16
- context: feat/chat-compact。ユーザーの問い「Agent SDK 使用時の Compaction はどういう処理に
  なっている?」を調べたところ、圧縮は CLI が自前で行い、deck は `system/status` から許可モードしか
  読まず `compact_boundary` も扱っていなかった。圧縮中は「実行中」と区別がつかず、会話欄は圧縮後も
  全部そのまま、コンテキスト表示は次の応答まで圧縮前の値、という状態だった。
- change: §9 を新設。Why = メッセージの並びは型定義からは組み立てられなかった — `status` が
  ターンの開始時にも `'requesting'` で流れること、`/compact` の最後に `result` が来ること
  (PTY の hook 経路では来ない。実測する前は「実行中のまま残る」ことを疑っていた)、失敗時に CLI が
  自分で合成の assistant メッセージを出すこと、要約が合成の user メッセージで届くこと。
  How = `'compacting'` のときだけ「圧縮中」を立てる / `compact_boundary` を会話欄の区切りにして
  `post_tokens` でコンテキスト表示を即座に下げる / CLI ビューはトランスクリプトの同じ行から出す。
  **退けた案**: (a) 失敗時に自前のイベントを出す — 実測したケース (会話が空) では CLI の文言が既に
  表示されるので二重になる。自動の圧縮の失敗は測れておらず、測れたら見直す。(b) CLI ビューにも
  「圧縮中」を出すために PreCompact hook を登録する — hook の登録集合と PTY の状態機械に触る変更に
  なり、同じ情報はターミナルの TUI が出している。(c) 要約の本文を区切りの下に畳んで見せる —
  「モデルが今何を覚えているか」を確かめられて有用だが、境界と要約が別メッセージで届くので順序に
  依存した結合になる。要望が出たら扱う。
- supersedes: — (§6 の「Query の options / ストリームで測った型」の続き。§5 に検証手段を 1 つ足した
  006 とは独立)
- result: 実サーバーコード (`AgentSessionManager`) 経由の実測で、「圧縮中」の遷移 [true, false]、
  区切りイベント 1 件 (manual / 41,400 → 13,992 トークン / 8,217ms)、コンテキスト表示 13,992、
  待機へ復帰、指示として表示されるのは自分が送った 2 件だけ。会話が空のときは区切りなし・CLI の
  文言のみ。隔離ブラウザーで「圧縮中…」が「実行中…」と二重に出ないこと、区切りの文言 (手動 / 自動 /
  値が欠けた形)、コンテキスト表示、エラー 0 件を確認。typecheck 通過、1300 テスト通過。
  自動の圧縮は未測定のまま。