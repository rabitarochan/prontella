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

import type { HookCallback, HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';

export const REPORT_TOOL = 'mcp__prontella__post_report';

const SESSION_RULES = `# Prontella 分報ルール

このセッションは Prontella (司令塔 UI) から起動されています。リーダーやチームメンバーは
複数のエージェントの分報をタイムラインで眺めているので、作業の様子を MCP ツール
\`post_report\` で分報チャンネルに流すつもりで、作業を進めながら投稿してください
(最後にまとめて 1 回ではなく)。

投稿するタイミング:
- 着手するとき: これから何をするか (state=working)
- 節目ごと: 調べて分かったこと、書き終えたもの、テストの結果、方針の変更、つまずき (state=working)
- 人間の判断が必要なとき: 選択肢を decision に並べる。止まるなら state=blocked
- 進められないとき: blocker を書く (state=blocked)
- 指示された作業を終えたとき: state=done でまとめる。タイムラインで目立って表示される

目安: ツールを数回使うごと、または数分ごとに 1 件。1 件は X の投稿のように短く (1〜3 行)。

項目:
- state: working (作業中) / done (今の指示は完了) / blocked (進められない)
- done: 本文。working ならいま何をした・分かったか、done ならやったことの要約
- next: 次にやること
- decision: 人間に判断してほしいこと。無ければ省略
- blocker: ブロッカー。無ければ省略

返答本文に書くのとは別に、必ずツールで投稿すること。`;

const TURN_REMINDER =
  'Prontella: 作業中も節目ごとに post_report で分報を投稿し (短く、X の投稿のように)、指示を終えたら state=done でまとめること。';

/**
 * hook イベントへの応答本文 (PTY セッションの HTTP hook 用)。Prontella 管理下の
 * セッション (applied) でなければ何も注入しない (設計の「PRONTELLA_SESSION_ID が
 * 無ければ何もしない」に相当)。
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

/**
 * SDK チャットセッション用 (query の options.hooks)。SDK では SessionStart フックが
 * 発火しない (2026-11-03 実測、UserPromptSubmit は届く) ので、セッション最初の
 * UserPromptSubmit で全文、以後は 1 行のリマインドを注入する。セッションごとに呼ぶこと。
 */
export function sdkHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  let first = true;
  const hook: HookCallback = async () => {
    const additionalContext = first ? SESSION_RULES : TURN_REMINDER;
    first = false;
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } };
  };
  return { UserPromptSubmit: [{ hooks: [hook] }] };
}
