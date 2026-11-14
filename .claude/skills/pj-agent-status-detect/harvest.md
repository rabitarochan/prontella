# Harvest Log — pj-agent-status-detect

## 001: hook のマッピングは実ペイロードの真理値表を作ってから書く

- date: 2026-08-30
- context: 「サブエージェントが実行中なのに取れない。実行中ではなく待ち状態に
  なってしまう」というユーザー報告から、Orca (stablyai/orca) の実装を参考に
  claude-deck3 の hook ベース検知を作り直した。旧実装は hook ペイロードのうち
  `hook_event_name` / `message` / `notification_type` の 3 つしか転送しておらず、
  `tool_name` `tool_input` `agent_id` `background_tasks` を捨てていた。また
  `Stop` を無条件で idle にしていた。
- change: Why = **リードの `Stop` は子の走行中に飛ぶ**(Agent ツールは非同期で、
  子が終わるとリードが新ターンで再起動される)。並列 Explore 2 本の実測で `Stop` が
  3 回飛び、`background_tasks` が空になる最後の 1 回だけが本当の完了だった。
  これが「実行中なのに待ち状態」の直接原因。親子の判別器は **`agent_id` の有無だけ**で、
  `session_id` も `transcript_path` も親子で同一。`SubagentStop` に載る
  `background_tasks` は古く(当人が running のまま)、そこで畳み込むと止めた子が復活する。
  How = §0 の計測手順(使い捨て HTTP 受信サーバー + `claude -p` で真理値表を作り、
  表にある分岐だけ実装する)を先頭に置き、§1-4 に判別器・完了ゲート・畳み込み規律を、
  §6 に「hook を受けたセッションは hook が権威」を書いた。
  **代替案「hooks と TUI ヒューリスティックを同じ状態機械へ対等に流す」(旧設計) は退けた** —
  `PROMPT_RE` (`❯ 1.`) がエージェントの出力本文に当たって実行中を waiting に落とし、
  スピナー 3 秒タイムアウトが長時間ツールと子を idle に落とすため、hook が正しくても
  ヒューリスティックが上書きしてしまう。
  **Orca の「`background_tasks` の非エージェント走行分も完了ゲートに入れる」も退けた** —
  `run_in_background` の dev サーバーは終わらないのが正常で、恒久 busy になる。
  `type: 'subagent'` のみをゲートに使い、他は表示フラグにとどめる。
- supersedes: —
- result: 純関数の状態機械 (`server/claudeHookState.ts`) と実測シーケンスを写した
  単体テスト 26 件。隔離サーバー + 実 `claude` の E2E で「親の `Stop` 後も子が終わるまで
  busy 維持」を実測。UI は実記録ペイロード 21 件の再生で DOM がサーバー API と全ステップ
  一致することを確認。敵対的入力(XSS・巨大本文・不正 JSON・50 子)も通過。

## 002: hook 設定は `--settings` に据え置く(Orca の settings.json 方式を退けた)

- date: 2026-08-30
- context: 001 で転送を `type: "http"` の HTTP hook に移行した直後、ユーザーから
  「Orca と同様に user の settings.json に含めるのはどうか」と問われた。Orca は
  `~/.claude/settings.json` に管理エントリーをマージするので、手打ちの `claude` や
  `claude -c` でも検知が効く(claude-deck3 の `--settings` 方式では効かない)。
- change: Why = Orca が settings.json に置けるのは、**フックがスクリプトで自己ゲートできる**
  から(`ORCA_PANE_KEY` が空なら即 exit)。HTTP hook に条件分岐は書けないので、
  Orca 方式を丸ごと踏襲すると**マシン上のすべての claude が、何もしない場合でも
  1 イベントあたりプロセス起動を払う**。実測(高負荷時): HTTP 24ms に対し
  bash+curl 610ms、自己ゲートで即 exit しても 295ms、PowerShell ラッパー 1249ms。
  `PreToolUse`/`PostToolUse` はサブエージェント内のツールでも発火するため本数ぶん積み上がる。
  併せて「deck 停止中の騒がしさ」も測り、**可視エラーは `SessionEnd` の 1 行だけ**で
  他イベントの失敗は無音だと分かった(= settings.json + HTTP hook という Orca に無い
  組み合わせも技術的には成立する)。
  How = ユーザーの判断で `--settings` 据え置き。SKILL.md §5 には HTTP hook の契約と
  コスト実測表を残し、`~/.claude/settings.json` は**読むだけ**(`allowedHttpHookUrls` /
  `allowedEnvVars` による無効化を起動時に警告)という線を明記した。
  **退けた案 (a) settings.json + 自己ゲートするコマンドフック(Orca 完全踏襲)** —
  今回 HTTP hook 化で消したプロセス起動コストを全 claude セッションに戻すことになる。
  **退けた案 (b) settings.json + HTTP hook** — 速度は保てるが、ユーザー所有ファイルの
  書き換え(マージ/除去/排他)が要り、deck 外の claude のペイロードも 127.0.0.1 の
  deck ポートへ飛ぶ。ユーザーが「実ファイル未変更・後始末不要・漏れゼロ」を選んだ。
- supersedes: —(001 の転送方式そのものは据え置き。置き場所だけを決めた)
- result: コード変更なし。制約として「デッキの `✦ Claude 起動` 以外で立てた claude
  (手打ち・`claude -c`・TUI 内での再起動) には hooks が付かず、サブエージェント表示が
  出ない」が残ることをユーザーに明示して合意した。

## 003: hook の env 名は「両端」で持つ契約として扱う (§5)

- date: 2026-09-01
- context: 製品名の改名 (claude-deck3 → Prontella) で `CLAUDE_DECK_TERM` を
  `PRONTELLA_TERM` へ変えた。§5 は hook 設定 JSON の形状と allowedEnvVars の交差までは
  書いていたが、「その名前を注入する側 (server/pty.ts) と参照する側 (server/hooks.ts) が
  対である」ことは書いていなかった。
- change: §5 に「両端で持つ契約」を追加。Why = 片方だけ変えると hook は空文字のヘッダーを
  送り、受け側は未知の term として黙って捨て、TUI ヒューリスティックへ静かに退行する。
  型検査もテストも green のままで、鈍るのは画面のステータスだけなので気づけない。
  How = 名前を変えるときは両ファイルを同一の変更として扱い、PTY 側は `$env:<VAR>` の
  書き出し、hook 側は `X-Deck-Term` 付き POST でのステータス遷移、の 2 点を実測する。
- supersedes: —
- result: 改名の隔離検証で両端 (PTY への注入・hook ヘッダー経由の busy 遷移) を実測し 19/19 PASS。

## 004: HTTP hook の応答は「状態の受領」だけでなく「文脈の注入」にも使える (§5)

- date: 2026-11-04
- context: 分報 (times) 機能で、PTY の Claude Code に「post_report ツールで分報を投稿せよ」という
  ルールを渡す必要が出た。CLAUDE.md に書く案は worktree ごとにファイルを汚す。既存の HTTP hook
  (`/api/agent-events`) の応答本文に `hookSpecificOutput.additionalContext` を載せると、
  SessionStart と UserPromptSubmit でモデルに届くことを隔離 E2E と実セッションで確認した
  (a9cfbec / 56734c2)。同時に、MCP サーバー (`--mcp-config`) のヘッダーでも
  `${PRONTELLA_TERM}` が展開され、hook と同じ env 名で投稿元セッションを引き当てられること、
  `--settings` の `permissions.allow` で `mcp__prontella__post_report` を許可ダイアログなしに
  できることを確認した。
- change: §5 に「応答で文脈を注入する」項を追加。Why = 受領経路が既にあるので、追加の配信経路を
  作らずにセッション固有のルールを渡せる。How = SessionStart に全文・UserPromptSubmit に 1 行の
  リマインド、**他のイベント (Stop 等) には `{}` を返す** — 応答本文で止めてはいけない
  (`server/times/rules.ts` の `hookResponse()`)。管理外の term には従来どおり `{}`。
  **SDK セッションには同じ hook 名でも届き方が違う** (SessionStart が発火しない) ので、
  そちらは [[pj-agent-sdk-control]] §6。
- supersedes: —
- result: 隔離 E2E (`vt/times-01/e2e.mjs`) で SessionStart → 全文 / UserPromptSubmit → 短文 /
  未知 term → `{}` / Stop → `{}` を確認。実セッションでエージェントが自発的に着手・完了の分報を
  投稿した (ユーザー確認済み)。

## 005: 本文は自己申告させず、トランスクリプトから拾う (§9 追加、§5 の注入の位置づけ変更)

- date: 2026-11-10
- context: 分報の粒度が出ないという報告を受け、実データで測った。`times.db` 221 件と実トランスクリプト
  250 ターンの突き合わせで、post_report の途中経過は 120 ツールのターンでも 1.4 件、ツールを使った
  ターンの 3 割強で 0 件。本文のテキスト片は同じターンに 7 件あった。004 で注入したルールは
  「届く」が「守られない」。
- change: §9 を追加 (hook の `transcript_path` を tail する。本文は発火の約 300ms 後に書かれる /
  Stop では待ち直す / `last_assistant_message` は SubagentStop にも載る / 子の完了通知は
  `<task-notification>` で始まる UserPromptSubmit)。§5 の注入の項は「現在は使っていない」に改めた。
  Why = 欲しい粒度は既に本文にあり、モデルの協力を前提にしない方が確実でコードも減る
  (MCP サーバー・ルール注入・許可設定を削除)。**代替案「プロンプトを強める」は退けた** —
  守られない原因は文面ではなく自発投稿という構造にある。
- supersedes: 004 の「分報ルールの注入に使用」(注入の仕組み自体の実測は有効なまま)
- result: `claude -p` の 3 シナリオで真理値表を採取 (連続ツール / 6 秒のツール / バックグラウンドの子)。
  隔離サーバーへの hook 再生 + 実トランスクリプト行で「指示 → 途中経過 2 件 → 完了報告」を確認、
  SDK 経路は `vt/times-01/sdk-probe7.ts` で実モデル 1 ターンを確認。
## 006: 対話 TUI の質問・プラン承認を PermissionRequest hook の保留で答える (§10 追加)

- date: 2026-11-10
- context: CLI (PTY) セッションの AskUserQuestion / ExitPlanMode は分報カードから答えられず、
  「ターミナルで回答」へ飛ぶだけだった。§0 は PermissionRequest を「`claude -p` では採れない」と
  していたので、対話 TUI を node-pty + @xterm/headless で駆動する計測ドライバーを書いて採った。
- change: §10 を追加 (この 2 ツールで PermissionRequest が発火する / 保留中も端末のダイアログは出たまま /
  応答本文の形 / ExitPlanMode の allow は updatedInput 必須 / setMode / 後始末は PostToolUse と接続断の
  2 系統)。§5 の「他のイベントには `{}`」に例外の参照を足した。
  Why = hook の応答で決着できるので、TUI へのキー入力の再現 (画面文言に依存して壊れやすい) が要らない。
  **代替案「PreToolUse で保留」は退けた** — PermissionRequest はダイアログと並走するので、
  端末の前にいる人の操作を奪わない。
- supersedes: —
- result: 計測ドライバーで 9 回の保留を採取 (質問の回答 / 端末側で回答 / Esc / プラン差し戻し /
  allow のみ = 無視 / allow + updatedInput / setMode default・auto)。稼働中の開発サーバーで実 CLI
  セッションを起こし、分報の画面から質問回答・追加指示つき差し戻し・承認、端末側の回答と Esc での
  カード回収を確認。

## 007: 保留の切断は Esc と timeout で同じ形 / shell もターン終了 (§9・§10 追記)

- date: 2026-11-11
- context: 006 と 005 で「未確認」として残した項目を実機で潰した。Esc 後にステータスが waiting のまま
  固着する既知の挙動も、保留中の接続断という新しい信号で直せることが分かった。
- change: §10 に「Esc は Stop も他の hook も出さない → 切断をリードの Stop として扱う」「hook の timeout も
  応答なしの切断で、判別器は経過時間だけ」「12 分の保留後も応答が通る」を追記。§9 に「`--continue` で
  履歴は流れ込まない (実測)」「shell に戻った場合もターン終了として最後の本文を完了に格上げする」を追記。
  Why = Esc と timeout を取り違えると、前者は waiting 固着、後者はダイアログが残っているのに idle になる。
- supersedes: 005 の「resume の分岐は未実測」
- result: 計測ドライバーで timeout 20 秒 (切断・ダイアログ残存) と Esc (切断・イベントなし・入力待ち) と
  749 秒の保留後の回答を採取。稼働中の開発サーバーで、Esc 後に idle へ戻り次の指示が通ること、
  PTY で流した `claude -p` の最終本文が完了報告になること、`--continue` 後の指示で履歴が増えないこと、
  同じ worktree の 2 セッション並走で投稿が混ざらないことを確認。

## 008: 通常の許可要求・実行中の追加指示・トランスクリプトの中身を実測 (§10 追記)

- date: 2026-11-11
- context: SDK ではなく CLI を中心に据え、その上に GUI (チャット表示) を載せられるかの判断材料として、
  006 で測らなかった 3 点を同じ計測ドライバーで採った (matcher なしで全 PermissionRequest を保留)。
- change: §10 に「通常ツールの allow / deny / 常に許可」「実行中の指示は即 UserPromptSubmit」
  「tool_result は載るが thinking は空」を追記。製品コードは変えていない (保留対象は 2 ツールのまま)。
  Why = GUI を CLI の上に載せる設計の可否がこの 3 点で決まるため、実装より先に真理値を採った。
- supersedes: —
- result: PowerShell の New-Item で allow (ファイル作成) / deny (未作成、理由文がツール結果に載る) /
  suggestions 返し (モードが acceptEdits に変わる) を確認。Start-Sleep 20 の実行中に打った指示は
  11 秒後に UserPromptSubmit、同じターンで応答。thinking は 2 ブロック中 0 件が非空。

## 009: 全ツールの許可要求を保留し、CLI セッションをチャット画面で見せる (§10 改訂)

- date: 2026-11-11
- context: SDK ではなく CLI を中心にし、GUI をその上に載せる方針 (Enter 改行 / Ctrl+Enter 送信、
  サブスクリプションの懸念なし、CLI の新機能、remote-control)。008 の計測で成立が分かったので、
  新しいタイルビュー「Claude Code (CLI)」として試作した。
- change: §10 の打ち手を「2 ツールだけ保留」から「全ツール保留 (matcher なし)」へ。追記 = 端末の「No」は
  Esc と同じ形 / 許可要求は直列で tool_use_id が無い / 実行中の Esc も Stop を出さないので停止ボタンは
  Stop 相当を合成する / Shift+Tab の巡回順 / CLI パネルの構成 (`server/ptyChat.ts`)。
  Why = GUI から全操作を閉じるには通常ツールの許可も答えられる必要があり、保留を広げる前に
  「端末側で拒否したときの形」と「並列時の順序」を測らないと片付けの判別器を誤る。
- supersedes: 006 の「保留するのは AskUserQuestion / ExitPlanMode だけ」、008 の「製品コードは変えていない」
- result: 稼働中の開発サーバーの新パネルで、指示 → ツールカード → 応答、モード切り替え (自動 → 手動)、
  許可 / 拒否 / 常に許可 (モードが編集自動承認に変わる)、実行中の追加指示 (同じターンで処理)、
  停止 (待機中へ戻る)、質問カードの回答、端末側で答えたときのカード消去を確認。1141 テスト green。
  未確認: 子の許可要求、プラン承認をこのパネルから (分報カードでは確認済みの同じ経路)、remote-control 併用。

## 010: 思考の要約をトランスクリプトに残す (--thinking-display summarized)

- context: 2026-11-11。分報の目的 (エージェントが何を観測し、何を考えて作業したかを思考の単位で
  後から読む) を満たす材料を探した。保存済みの SDK セッション 3 本の思考 81 件のうち中身があるのは
  1 件で、CLI のトランスクリプトも空だった (008)。
- change: `claudeCommand()` に `--thinking-display summarized` を足し、§10 の「thinking は空」を
  「既定では空、この引数で要約が入る」に改めた。Why = 思考ブロックはツール群の前に 1 つずつ出るので、
  中身さえ入れば区切りを作らずに「考えている単位」で読める。要約であって全文ではない。
- supersedes: 008 の「thinking ブロックは中身が空 — 思考の表示には使えない」
- result: 稼働中の 3711 で CLI セッションに指示 1 通 → CLI パネルの thinking イベントが 65 字 / 143 字
  (従来は 0 字)。typecheck 通過、1141 テスト通過。単体の PTY プローブは信頼確認ダイアログから先へ
  進まず使えなかった (端末の問い合わせに応答しないためと推測、未確認)。

## 011: 分報の途中経過を「思考ブロックの最初の 1 文」に変える (§9 改訂)

- context: 2026-11-11。ユーザーが分報に求めていたのは「何を観測し、何を考えて作業したかを、ツール粒度で
  なく思考の単位で後から読める」ことで、本文のテキスト片 (§9 の旧方式) は実況でしかなく、取り下げが
  検討された。010 で思考の要約が取れるようになり、冒頭の 1 文が観測か結論になっていると分かった。
- change: `TurnReporter` を追加し、SDK チャットと PtyCapture の両方を通す。出すのは 指示 / 思考の最初の
  1 文 / ターン最後の本文。Why = 思考ブロックは考えている単位ごとに 1 つ出るので区切りを作らずに済み、
  追加費用も無い。思考の後の本文を捨てるのは、同じ内容の実況が二重に並ぶため。思考が無いターン
  (簡単な作業・要約が空) では本文に戻す。**代替案「ターン終了時に別モデルで要約」は退けた** — 費用が
  かかり、判断の部分が要約モデルの推測になる。**「日本語で出す」は実現できなかった** (CLAUDE.md の
  Thought: ja-JP は各ターン最初の一言にしか効かない。ユーザー設定で 2 回、プロジェクト設定で 1 回測定)。
- supersedes: §9 の「本文のテキスト片をそのまま途中経過にする」
- result: 稼働中の 3711 で SDK / CLI とも instruction → working (思考の 1 文) ×2 → done (最終報告) に
  なることを確認。typecheck 通過、1143 テスト通過。
