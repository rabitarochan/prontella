// CLI (PTY) の Claude が出す許可要求 (AskUserQuestion / ExitPlanMode を含む) を、GUI のカードから答えるための純関数。
// PermissionRequest の HTTP hook を保留し、人が答えたらその応答本文で決着させる。
// 実測 (claude 2.1.322、対話 TUI、2026-11-10):
// - hook を保留している間も端末のダイアログは出たまま (どちらからでも答えられる)
// - 端末側で答えると、保留中の接続は切れずに PostToolUse が来る。Esc で取り消すと接続が切れる
// - ExitPlanMode の allow は updatedInput (元の入力) を添えないと無視される

// - 通常ツールの許可要求も同じ形で保留できる。端末で「No」を選ぶと Esc と同じく接続が切れてターンが止まる
// - 並列ツールの許可要求は 1 件ずつ直列に来る (前のツールの PostToolUse の後に次の PermissionRequest)。
//   PermissionRequest に tool_use_id は無いので、片付けの照合はツール名で行う

/** 保留する hook の上限 (秒)。人の回答を待つので長い。切れると接続だけが切れ、端末のダイアログは残る (実測)。 */
export const DECISION_TIMEOUT_SEC = 24 * 60 * 60;

/**
 * 応答する前に保留中の接続が切れたとき、それが端末側の Esc (ターン中断) かどうか。
 * 実測: Esc は即座に接続が切れ、Stop も他の hook も来ずに入力待ちへ戻る。hook の timeout も
 * 同じ形 (応答なしの切断) で切れるが、こちらはダイアログが残る。区別できるのは経過時間だけ。
 */
export function closedByInterrupt(heldMs: number): boolean {
  return heldMs < DECISION_TIMEOUT_SEC * 1000 - 5_000;
}

/** 保留した PermissionRequest hook への応答本文。 */
export function decisionResponse(
  tool: string,
  input: unknown,
  decision: 'allow' | 'always' | 'deny',
  /** AskUserQuestion の回答 (質問文 → 選択ラベル) */
  answers?: Record<string, string>,
  /** ExitPlanMode 承認後のモード。無指定は手動確認 (default)。積まないと CLI はプラン前のモードへ戻し、ボタンの文言とずれる */
  mode?: 'acceptEdits' | 'auto',
  /** 拒否時にモデルへ返す文 (プランへの追加指示) */
  message?: string,
  /** hook ペイロードの permission_suggestions。'always' のときそのまま返すと端末の 2 番目の選択肢と同じに効く (実測) */
  suggestions?: unknown,
): object {
  const dialog = tool === 'AskUserQuestion' || tool === 'ExitPlanMode';
  const body =
    decision === 'deny'
      ? { behavior: 'deny', message: message || 'ユーザーがダイアログで拒否しました' }
      : {
          behavior: 'allow',
          // 通常ツールは素の allow で通る (実測した形のまま送る)
          ...(dialog ? { updatedInput: tool === 'AskUserQuestion' && answers ? { ...(input as object), answers } : input } : {}),
          ...(tool === 'ExitPlanMode'
            ? { updatedPermissions: [{ type: 'setMode', mode: mode ?? 'default', destination: 'session' }] }
            : decision === 'always' && !dialog && Array.isArray(suggestions)
              ? { updatedPermissions: suggestions }
              : {}),
        };
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: body } };
}

/** 後続の hook が「このツールのダイアログはもう片付いた」ことを示すか (端末側で答えた場合の回収)。 */
export function settlesDecision(payload: Record<string, unknown>, tool: string): boolean {
  if (payload.agent_id) return false; // 子のイベントでリードのダイアログは片付かない
  switch (payload.hook_event_name) {
    case 'Stop':
    case 'UserPromptSubmit':
    case 'SessionEnd':
      return true;
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // 同じメッセージで並列に呼ばれた別ツールの完了では片付けない
      return payload.tool_name === tool;
    default:
      return false;
  }
}
