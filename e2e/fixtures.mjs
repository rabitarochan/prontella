// e2e 用の資材: Claude Code が ~/.claude/projects に残す形の「会話の記録」を、使い捨てのホームに置く。
// 実物の Claude を起動せずに、「以前のセッション」の一覧と再開の入口を試すため。
//
// 形は実物の記録 (Claude Code 2.1.328) の user / assistant 行から写した。これで SDK の
// listSessions / getSessionMessages が会話として読めることは、置いた直後に実測してある。

import fs from 'node:fs';
import path from 'node:path';

/** Claude Code が会話を置くフォルダーの名前: cwd の英数字以外を `-` に置き換えたもの。 */
const projectDirName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * `cwd` で始めた会話を 1 つ置く。`at` は最後の更新時刻 (一覧はこの新しい順に並ぶ)。
 * @param {string} home 使い捨てのホーム
 * @param {string} cwd 会話を始めたディレクトリー (worktree)
 * @param {{ id: string, prompt: string, reply: string, at: Date }} conversation
 */
export function writeConversation(home, cwd, { id, prompt, reply, at }) {
  const dir = path.join(home, '.claude', 'projects', projectDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const common = {
    sessionId: id,
    cwd,
    isSidechain: false,
    userType: 'external',
    version: '2.1.328',
    entrypoint: 'cli',
    gitBranch: 'main',
  };
  const uuid = (n) => `${id.slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const rows = [
    {
      ...common,
      type: 'user',
      uuid: uuid(1),
      parentUuid: null,
      timestamp: new Date(at.getTime() - 1000).toISOString(),
      message: { role: 'user', content: prompt },
    },
    {
      ...common,
      type: 'assistant',
      uuid: uuid(2),
      parentUuid: uuid(1),
      timestamp: at.toISOString(),
      message: {
        id: `msg_${id.slice(0, 8)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  fs.utimesSync(file, at, at);
}
