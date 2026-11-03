/**
 * Prontella 経由で起動したセッションにだけ注入する「分報ルール」。
 *
 * 注入経路は HTTP hook の応答 (hookSpecificOutput.additionalContext)。
 * 各プロジェクトの CLAUDE.md やユーザーのグローバル設定には書かない。
 *
 * 実測 (2026-11-03, claude 2.1.317): UserPromptSubmit の HTTP hook 応答の
 * additionalContext はモデルに届く。SessionStart は print モードでは発火しない
 * (対話 TUI のみ) ので、冒頭の全文は SessionStart、各ターンは 1 行のリマインドにする。
 */

export const REPORT_TOOL = 'mcp__prontella__post_report';

const SESSION_RULES = `# Prontella 分報ルール

このセッションは Prontella (司令塔 UI) から起動されています。人間は複数のエージェントを
並行して見ているので、作業の区切りごとに MCP ツール \`post_report\` で分報を投稿してください。

投稿するタイミング:
- 指示を受けて作業方針が決まったとき
- まとまった作業を終えたとき
- 人間の判断が必要になったとき (選択肢を decision に並べる)
- 進められなくなったとき (blocker)
- ターンを終えて返答する直前 (必ず)

項目:
- state: working (作業中) / done (今の指示は完了) / blocked (進められない)
- done: やったこと (1〜3 行)
- next: 次にやること
- decision: 人間に判断してほしいこと。無ければ省略
- blocker: ブロッカー。無ければ省略

返答本文に書くのとは別に、必ずツールで投稿すること。`;

const TURN_REMINDER = 'Prontella: ターンを終える前に post_report で分報を投稿すること (判断が要るなら decision に)。';

/**
 * hook イベントへの応答本文。Prontella 管理下のセッション (applied) でなければ
 * 何も注入しない (設計の「PRONTELLA_SESSION_ID が無ければ何もしない」に相当)。
 */
export function hookResponse(event: unknown, applied: boolean): Record<string, unknown> {
  if (!applied) return {};
  if (event === 'SessionStart') {
    return { hookSpecificOutput: { hookEventName: event, additionalContext: SESSION_RULES } };
  }
  if (event === 'UserPromptSubmit') {
    return { hookSpecificOutput: { hookEventName: event, additionalContext: TURN_REMINDER } };
  }
  return {};
}
