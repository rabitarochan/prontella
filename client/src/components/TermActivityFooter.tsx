import type { TerminalSession } from '../types';
import AgentActivityStrip from './AgentActivityStrip';

/**
 * ターミナルのタブ本文の下に出す、エージェントのアクティビティバー (実行中のツールと
 * サブエージェント)。動きが無ければ何も出さない。タイルのターミナルビューと、
 * 右ペイン / 下ペインのターミナルタブが使う。
 */
export default function TermActivityFooter({ session }: { session: TerminalSession | null }) {
  const activity = session?.activity ?? null;
  if (!activity || (activity.tool === null && activity.subagents.length === 0)) return null;
  return (
    <div className="term-statusbar">
      <AgentActivityStrip tool={activity.tool} toolSince={activity.toolSince} subagents={activity.subagents} />
    </div>
  );
}
