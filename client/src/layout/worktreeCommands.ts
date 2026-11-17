/**
 * 表示中のワークスペースが提供するコマンドのレジストリ。search/registry.ts の
 * FilesTabHandle と同じ流儀のモジュール状態 — コマンドパレットだけが読む。
 *
 * ワークスペースは複数あるが、スロットは 1 つ: コマンドの宛先は「いま画面に出ている
 * ワークスペースの、フォーカスのあるタイル」なので、表示中のワークスペースだけが登録する
 * (WorkspaceArea)。切り替えると、前のワークスペースが外して次が入れる。外すときは key を
 * 照合するので、順序が前後しても次の登録を消さない。
 */
export interface WorktreeCommands {
  /** 登録したワークスペースの id (外すときの照合用)。 */
  key: string;
  /** フォーカス中のタイルの worktree で、ターミナルに Claude Code を起動する。 */
  launchClaude: () => void;
  /** フォーカス中のタイルの右ペイン / 下ペインを開閉する (ペインはタイルごと)。 */
  togglePane: (side: 'right' | 'bottom') => void;
}

let active: WorktreeCommands | null = null;

export function setActiveWorktreeCommands(cmds: WorktreeCommands): void {
  active = cmds;
}

export function clearActiveWorktreeCommands(key: string): void {
  if (active?.key === key) active = null;
}

export function getActiveWorktreeCommands(): WorktreeCommands | null {
  return active;
}
