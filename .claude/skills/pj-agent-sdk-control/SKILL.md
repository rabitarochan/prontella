---
name: pj-agent-sdk-control
description: >
  prontella で Agent SDK の control request (supportedCommands / supportedModels /
  usage_EXPERIMENTAL_* 等、プロンプトを送らずに Query から引くデータ) を使って
  サーバー側に機能を足すときの定石。Query の寿命設計 (常駐 1 本 + single-flight +
  TTL)、EXPERIMENTAL API の縮退規律、型定義より広い実ペイロードの扱い、実資格情報が
  要る機能の検証の切り分けまで。加えて Query の options で叩いて初めて分かった型
  (hooks の SessionStart は SDK で発火しない / allowedTools は canUseTool を影にする /
  createSdkMcpServer の alwaysLoad / 許可要求のグローバル配信)、最初のターンより前に
  model / effort / 許可モードを知る方法 (getSettings / permissionMode / system/status)、
  会話の圧縮 (compaction / /compact / compact_boundary / status 'compacting') の追い方。
  @anthropic-ai/claude-agent-sdk / query() / Query / usage / rate limit / 使用量 /
  supportedModels / supportedCommands / control request / sdk.d.ts / options.hooks /
  UserPromptSubmit / mcpServers / createSdkMcpServer / canUseTool / allowedTools /
  getSettings / get_settings / effort / permissionMode / モデル表示 / リモートコントロール に触る
  実装・調査タスクを委任するとき、brief の References にこのファイルのパスを入れる。
---

# pj-agent-sdk-control — Agent SDK の control request で機能を作る定石(prontella)

## 収録基準

**型定義とドキュメントを読んだだけでは分からず、実際に叩いて初めて分かった型**だけを載せる。
SDK の一般的な使い方 (query の呼び方・メッセージの流し方) は載せない。
1 項目は「機構 → 打ち手」で 10 行以内。

## 0. 経路の切り分け — hook と control request は別物

prontella が Claude から情報を得る経路は 2 つあり、**設計上の制約がまったく違う**。

| | hook (`/api/hooks/*`) | control request (`Query` のメソッド) |
| --- | --- | --- |
| 向き | Claude → deck の**プッシュ** | deck → Claude の**プル** |
| 対象 | エージェントの実行状態・ツール・サブエージェント | コマンド一覧・モデル一覧・使用量 |
| 前提 | `--settings` 注入済みの PTY セッション | **生きている `Query` オブジェクト 1 つ** |
| 定石 | [[pj-agent-status-detect]] | このスキル |

**「エージェントが今何をしているか」は hook、「アカウント/CLI が持っている静的〜準静的な
データ」は control request**。混同すると、hook が届かないセッション (素のシェル) を
永久に待つ実装や、逆に control request を毎ターン叩く実装になる。

## 1. control request は「プロンプトを 1 通も送らずに」呼べる — Query の寿命はこれで決まる

- **機構**: `query({ prompt, options })` は**最初の入力メッセージまで CLI の起動を遅延する**が、
  control request を投げると**そこで起動する**。したがって「解決しない AsyncIterable を prompt に
  渡した Query」に対して `supportedCommands()` / `supportedModels()` /
  `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` を呼べる。
  **モデル呼び出しは走らないのでトークンは消費しない**
  (`agentSession.ts` の create が同じことを「CLI の先行ウォームアップ」として既にやっている)
- **コストの実測 (2026-08-30、usage で計測)**: **初回 14.2 秒 / 2 回目 2.8 秒 / 3 回目 1.9 秒**。
  初回のほぼ全部が CLI の起動。**毎回 spawn すると毎回 14 秒**
- **打ち手**: チャットと無関係にデータが要る機能は、**専用の Query を 1 本だけ遅延生成して
  常駐させる**。そのうえで **TTL キャッシュ + single-flight** (同時呼び出しを 1 本に束ねる) を
  必ず付ける — 初回が十数秒かかるので、束ねないと起動が多重に走る (`server/usage.ts` が実装例)
- **プロセスが死んだら次回作り直す**。control request が reject したら Query を捨て、
  **指数バックオフ**で再試行する。落ちたまま毎回 14 秒待たされる方が実害が大きい

## 2. EXPERIMENTAL な API は 1 ファイルに閉じ、失敗を「機能なし」へ縮退させる

- **機構**: `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` の名前どおり、
  **メソッド名も戻り値の shape も予告なく変わる/消える**。SDK のバージョンを上げただけで
  `TypeError: fn is not a function` になりうる
- **打ち手**: 呼び出しを 1 モジュールに閉じ、**3 つの失敗をすべて同じ「利用不可」へ畳む** —
  ①例外 ②`typeof q.<method> !== 'function'` (SDK 未対応) ③データとしての不成立
  (`rate_limits_available === false` = API キー運用 / Bedrock / Vertex)。
  API は **200 + `available: false`** で返し、**500 にしない** — 補助表示の取得失敗が
  UI のエラーになってはいけない
- **クライアント側も「無ければ何も出さない」に倒す**。プレースホルダーやエラー表示を出すと、
  API キー運用のユーザーに一生消えない警告を見せることになる
- **検証項目に必ず入れる**: `ANTHROPIC_API_KEY` を立てた env で起動し、
  **`available:false` になってバーが出ない**こと (500 やエラー表示にならないこと)

## 3. 実ペイロードは型定義より「広い」 — 型にある鍵だけを読む

- **機構**: `sdk.d.ts` に載っている鍵は**実際に返ってくる鍵の部分集合**でしかない。
  usage の `rate_limits` には型定義に無いコードネーム鍵が多数混ざっていた (2026-08-30 実測:
  `tangelo` / `nimbus_quill` / `iguana_necktie` / `omelette_promotional` / `cinder_cove` /
  `amber_ladder` / `juniper_tide` / `seven_day_cowork` …)。ほぼ null だが値が入るものもある
- **打ち手**: **`sdk.d.ts` に宣言のある鍵だけを読み、残りは無視する**。
  「面白そうな鍵が来ているから使う」は、次のリリースで消える鍵に依存することを意味する。
  読んだ鍵は**自前の型へ写して**外へ出す (SDK の型をそのまま UI まで運ばない)
- **[[pj-agent-status-detect]] の「マッピングを書く前に実ペイロードで真理値表を作る」の裏返し**:
  あちらは「型/ドキュメントより実物が正」、こちらは「実物の方が広いので**型が正**」。
  違いは**契約の有無** — hook のペイロードは観測して合わせるしかないが、SDK の型定義は
  作者が意図的に絞った契約なので、そこから外れた鍵は契約外
- **null は 2 段階ある**: 枠そのものが null (`seven_day_opus: null`) と、
  枠はあるが値が null (`{ utilization: 0, resets_at: null }`)。**実測で `model_scoped[]` の
  `resets_at` が null になった** (枠が未アクティブのとき)。両方 null 安全に扱う

## 4. env は必ず `terminalEnv()` を渡す

`options.env` を指定するとサブプロセスの環境は**マージではなく完全置換**になる (SDK 仕様)。
`agentSession.ts` と同じく `childEnv.ts` の `terminalEnv()` のフルセットを渡し、deck の起動元
シェル由来の汚染 (`NODE_ENV=production` 等) を持ち込まない。詳細は [[pj-child-env]]。

## 5. 実資格情報が要る機能は、検証を 2 つに割る

- **問題**: [[pj-isolated-verify]] の隔離ホーム (`USERPROFILE` 差し替え) では
  `~/.claude/.credentials.json` が見えないため、**サーバー → SDK の実データ経路は測れない**。
  かといって実ホームでサーバーを起動すると `~/.prontella/` の共有資材に触れる
- **打ち手**: **サーバー層とクライアント層を別々に測る**。
  ①**実データ経路**は、サーバーを起動せずに **`tsx` からモジュールを直接 import して関数を叩く**
  (`node_modules/.bin/tsx.cmd --eval 'import("./server/usage.ts").then(...)'`)。
  実 env・実資格情報で走り、共有資材には触れない。**キャッシュ/single-flight の効きも
  ここで測れる** (2 回目が同一オブジェクトで返るか)
  ②**描画と購読**は隔離環境で、①で実際に返ってきた**ペイロードをそのまま使って**
  `window.fetch` を差し替えて測る (`Page.addScriptToEvaluateOnNewDocument` で注入)。
  ついでに**隔離ホームの素の状態が `available:false` の縮退経路そのもの**になるので、
  正常系と縮退系を 1 つの環境で両方踏める
- **合成ペイロードを自分で書かない** — ①で得た実物を貼る。型定義から想像して書くと、
  §3 の「型より広い」も「2 段階の null」も再現できず、検証が素通りする
- **①で `AgentSessionManager` ごと起こすとき** (`vt/times-01/sdk-probe3.ts` が例): 偽 WebSocket には
  `send` / `on` に加えて **`close()` が要る** (kill 時の pump が呼び、無いと TypeError で落ちて結果が
  出ない)。`schedulePersist` が**実 `~/.prontella/agent-sessions/` に一時レコードを書く**ので、
  最後に必ず `kill()` し、前後のファイル一覧の差が空であることを結果に含める。
  `PRONTELLA_METRICS=off` で起動し、メトリクスの dev ログも書かせない
- **「指示を送ったとき」の経路は、ローカルコマンドを指示にすればトークンなしで測れる**
  (2026-11-16 実測、CLI 2.1.322): `/usage` を prompt として送ると、モデルを呼ばずにターンが 1 つ回る
  (イベントは user → assistant (コマンド出力の合成) → result、status は busy → idle。トランスクリプトに
  assistant 行は無い)。ただし `system/init` が出て記録が書かれるので、**cwd は `vt/` 配下にし**、
  最後は `kill(id, { discard: true })` で記録ごと消す。実 `~/.claude/projects/` に cwd のスラッグ名の
  ディレクトリーが 1 つ増えるので、前後の一覧を比べて自分が作ったものだけ消す。タイムラインは
  `new TimelineStore(':memory:')` を渡して実 DB に触れない

## 6. Query の options で測った型 (hooks / mcpServers / canUseTool)

- **`options.hooks` の SessionStart は SDK セッションでは発火しない** (2026-11-03、2 回測定)。
  **UserPromptSubmit の `additionalContext` は届く**し、`systemPrompt: { type: 'preset',
  preset: 'claude_code', append }` も届く。打ち手: セッション単位のルール注入は
  「最初の UserPromptSubmit で全文、以後は 1 行のリマインド」にする (タイムラインが機械収集に変わったため
  現在この実装は無い。[[pj-agent-status-detect]] §9)。systemPrompt は既定のチャット挙動を変えるので使わない。
  PTY の HTTP hook では SessionStart が出る ([[pj-agent-status-detect]] §5) — **同じ hook 名でも
  経路で発火条件が違う**ので、片方で測った結果をもう片方に持ち込まない
- **`allowedTools` にツール名を書くと、SDK が毎セッション `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`
  警告を出す** (canUseTool を渡している場合)。打ち手: 無条件許可したいツールは `canUseTool` の
  入口で `{ behavior: 'allow', updatedInput }` を返す。警告なしで同じ効果
- **in-process MCP (`createSdkMcpServer`) は `alwaysLoad: true` を付ける**。ツール定義
  (zod shape と説明文) は HTTP MCP 側と 1 箇所で共有し、ハンドラーだけ term / cwd を閉じ込める。
  SDK は `zod` ^4 と MCP SDK ^1.29 を peer に持つので、HTTP 側と同じ zod インスタンスでよい
  (実装例だった `server/times/mcp.ts` はタイムラインの機械収集化で削除済み。パスは削除当時の旧称)
- **`canUseTool` で止まっている要求をグローバルに見せる**には、`pending` を `toInfo()` で
  `SessionInfo.requests` に写すだけでよい — 要求が入るとき `setStatus('waiting')` が、解消するとき
  `setStatus('busy')` が `/ws/events` に session を流すので配線は増えない。回答は別経路
  (`POST /api/agents/permission`) から来ても、WS と同じ `resolvePermission` に流す。
  実測の遷移: idle → busy → waiting(+requests) → busy → idle
- **思考ブロックは既定では中身が空で届く** (2026-11-11 実測: 保存済み 3 セッションの 81 件中 80 件が空)。
  `thinking: { type: 'adaptive', display: 'summarized' }` か `extraArgs: {'thinking-display': 'summarized'}`
  で要約 (英語) が入り、`thinking_delta` でも流れる。費用はほぼ同じ (同一課題で $0.453 → $0.445)。
  `agentSession.ts` は thinking の種別を変えない extraArgs 側を使い、`setMaxThinkingTokens` で
  on に戻すときも第 2 引数で `'summarized'` を渡す

## 7. リモートコントロールは非公開の control request で入る (VS Code 拡張と同じ)

- **機構 (2026-11-11、SDK 0.3.261 と 0.3.322 で実測)**: `sdk.d.ts` に無い
  `q.enableRemoteControl(enabled, name?)` が実行時に存在し、`{subtype:'remote_control'}` を送る。
  **プロンプト無しで呼べ**、`{ session_url, connect_url, bridge_session_id, bridge_epoch }` が返る。
  ストリームには `system`/`bridge_state` が `ready` → `connected` で流れる。off の戻り値は undefined。
  VS Code 拡張 (2.1.322) は同梱 SDK でこれを呼び、`bridge_state` の `failed` / `policy_disabled` で
  切断表示にしている — 接続を張るのは CLI プロセス自身で、TUI は関係ない
- **打ち手**: §2 の縮退規律をそのまま当てる — `typeof q.enableRemoteControl !== 'function'` と例外を
  同じ「使えない」に畳む (`agentSession.ts` の `setRemote`)。URL は `meta.remoteUrl` で配る
- **リモート発の指示は既定ではストリームに流れない** (2026-11-11、ユーザーの実機報告: 回答だけ
  表示され指示が出ない)。拡張は `extraArgs: {'replay-user-messages': null}` を渡している。
  付けると**自分が送った指示も同じ uuid・`isReplay: true`・content は string で戻る** (実測) ので、
  送信時に uuid を付けて控え、戻りを捨てる (`sentUuids`)。tool_result の user には `isReplay` が無い。
  resume では過去の指示は流れ直さない (実測)
  この指定でスマホ発の指示が画面に出ることはユーザーの実機で確認済み (2026-11-11)
- **未測定**: リモート発の指示の実ペイロード (`origin` / `isReplay` の有無。いまは「uuid が自分のもの
  でない本文つき user」を指示として扱い、`<` 始まりを捨てている)、リモート側の許可回答と
  `canUseTool` の優先関係
- **セッションの作成時に自動で有効にする** (2026-11-16、ユーザーの判断)。自動経路の失敗は
  `console.warn` だけにして会話へ出さない — API キー運用では毎セッション失敗するので、出すと全ての
  会話にエラー行が入る (メニューからの手動切替の失敗は従来どおり出す)。**「最初の指示で有効にする」は
  採らない**: 開いただけのタブのぶん claude.ai 側にセッションが立つのは避けられるが、まだ指示して
  いないタブへスマホから最初の指示を送れなくなる (実装・実測のうえで戻した。経緯は harvest 006)

## 8. 最初のターンより前に model / effort / 許可モードを知る

`system/init` は**最初のターンまで来ない**。それに頼ると、指示を送るまで model / effort / モードが
null のままになる (2026-11-16、SDK 0.3.322 / CLI 2.1.322 で実測)。

- **model と effort は非公開の `q.getSettings()` で読む**。`sdk.d.ts` にあるのは control request の型
  (`get_settings`) だけでメソッドの宣言は無いが、実行時には存在し、**プロンプト無しで呼べる**。
  戻りは `{ effective, sources, applied }`、`applied = { model: 解決済み id, effort, ... }`。
  `setModel` / `applyFlagSettings` の後も追従する (sonnet へ替えると effort が xhigh → medium、
  明示した effortLevel はモデルを替えても残る)。effort が null = effort を送らないモデル。
  §2 の縮退規律を当てる (メソッドが無い / 例外 / 形が違う、はどれも「何もしない」。
  `agentSession.ts` の `readAppliedSettings` / `refreshApplied`)
- **許可モードは `options.permissionMode` で渡すと起動時点で効く** ('auto' を渡す → 'auto'、
  渡さない → 'default')。起動直後の値を読む型つきの口は無い (`initializationResult()` の
  `current_permission_mode` は**型に無い鍵**なので測定にだけ使い、製品では読まない — §3)。
  **頼んだ値を初期表示にし、`system/init` と `system/status` で正す**。`setPermissionMode` の後は
  `system/status` に `permissionMode` が載って流れるので、リモート側のモード変更にも追従できる
- **解決済みの id だけでは、選ばれている一覧の行を決められない**。`supportedModels()` の 'default' 行は
  `{ value: 'default', resolvedModel: 'claude-fable-5-2', displayName: 'Default (recommended)' }` で、
  名前つきの行 ('fable') と同じ `resolvedModel` を持つ。選択はサーバーで別に持つ (`meta.modelChoice`。
  初期値は `effective.model`、無ければ 'default'。`setModel` で更新し、応答の model が選択行の
  `resolvedModel` と食い違ったら null に落とす)。'default' 行の表示名は、同じ `resolvedModel` を持つ
  名前つきの行の `displayName` から作る。**`description` は使わない** — 'default' 行ではモデル名
  ('Fable 5.2') だが他の行では散文で、モデル名が入る契約が無い (`client/src/chatModel.ts`)
- **未測定**: 実ターン後の `modelChoice` の追従 (`[1m]` つきの行などで応答の model と表記がずれないか)、
  auto モードが使えないアカウントで `permissionMode: 'auto'` を渡したときの挙動

## 9. 会話の圧縮 (compaction) はストリームのメッセージで追う

圧縮は CLI が自前で行う (自動 / 待機中 / `/compact`)。deck は何もしなくても動くが、**追わないと
画面に何も出ない** (2026-11-16、CLI 2.1.322 に `/compact` を送って実測)。

- **流れる順**: `system/status {status:'compacting'}` → `system/status {status:null,
  compact_result:'success'}` → `system/init` (出し直し) → `system/compact_boundary
  {compact_metadata: {trigger, pre_tokens, post_tokens, duration_ms}}` → 要約入りの user
  (`isSynthetic: true`) → `<local-command-stdout>` / `<command-name>` の user → `result`。
  **最後に `result` が来るので状態は待機へ戻る** — PTY の hook 経路では手動 `/compact` が Stop を出さず
  PostCompact だけが解除信号になる ([[pj-agent-status-detect]])。同じ操作でも経路で終わり方が違う
- **`status` は圧縮以外でも流れる**: ターンの開始時に `'requesting'`、`setPermissionMode` の後に
  `permissionMode` つき。「圧縮中」は **`'compacting'` のときだけ**立て、それ以外の status で降ろす。
  終了通知の取りこぼしに備えて `compact_boundary` と `result` でも降ろす
- **会話が空のとき**: `compact_result:'failed'` + `compact_error`、`compact_boundary` は出ない。同じ文言が
  `model: '<synthetic>'` の assistant として流れ、そのまま表示される。**自前の失敗表示を足すと二重になる**
- **要約の user メッセージは指示として出さない**。`isSynthetic` で落ちる (`'<'` 始まりの 2 件も同じ)
- **コンテキスト表示は `post_tokens` で即座に下げる**。応答の usage だけで更新していると、次の応答まで
  圧縮前の値が残る。`compact_metadata` は型にある鍵だけ読む (`cumulative_dropped_tokens` は型に無い)。
  CLI のトランスクリプトには同じ中身が camelCase で書かれる (`type:'system'` /
  `subtype:'compact_boundary'` / `compactMetadata`) ので、CLI ビューも同じ変換を通す (`compactEvent`)
- **検証**: `/compact` は要約のためにモデルを呼ぶ (§5 のローカルコマンドと違いトークンを使う)。
  haiku + effort low で「1 ターン + `/compact`」が最小。描画は、生きたセッションの `/ws/agent` ソケットへ
  実測した形のメッセージを `dispatchEvent(new MessageEvent('message', …))` で流し込めば、資格情報の無い
  隔離環境でも測れる (`liveSocket` は `ws.onmessage` で受ける)。`/m` は ChatView を単独で出すので、
  タイルやサイドバーを操作せずに ChatView の描画だけを測る最短の入口になる
- **未測定**: 自動の圧縮 (`autoCompactWindow` の下限が 10 万トークンで安く起こせない。手動と同じ種類の
  メッセージで届く前提)、自動の圧縮が失敗したときの表示、待機中の圧縮の最中に指示を送ったとき
