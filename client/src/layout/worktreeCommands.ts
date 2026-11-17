/**
 * フォーカスのある WorktreeView が提供するコマンドのレジストリ。search/registry.ts の
 * FilesTabHandle と同じ流儀のモジュール状態 — コマンドパレットだけが読む。
 *
 * worktree 画面は並べて開けるが、スロットは 1 つ: コマンドの宛先は「いまフォーカスの
 * ある画面」なので、その画面だけが登録する (WorktreeView の `focused`)。フォーカスが
 * 移ると、前の画面が外して次の画面が入れる。外すときは path を照合するので、順序が
 * 前後しても次の画面の登録を消さない。
 */
export interface WorktreeCommands {
  path: string;
  /** フォーカス中のタイルのターミナルで Claude Code を起動する。 */
  launchClaude: () => void;
  /** フォーカス中のタイルの右ペイン / 下ペインを開閉する (ペインはタイルごと)。 */
  togglePane: (side: 'right' | 'bottom') => void;
}

let active: WorktreeCommands | null = null;

export function setActiveWorktreeCommands(cmds: WorktreeCommands): void {
  active = cmds;
}

export function clearActiveWorktreeCommands(path: string): void {
  if (active?.path === path) active = null;
}

export function getActiveWorktreeCommands(): WorktreeCommands | null {
  return active;
}
