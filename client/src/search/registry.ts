/**
 * Registry of mounted FilesTab instances, so window-level hotkeys (Ctrl+P /
 * Ctrl+Shift+F) can find "the files view the user is working in". Plain
 * module state — only the keydown handler reads it, nothing subscribes.
 */
export interface FilesTabHandle {
  id: string;
  root: string;
  /** False while the tile shows another view (TileWorkspace uses display:none). */
  isVisible: () => boolean;
  openFile: (path: string) => void;
  openAtLine: (path: string, line: number, column?: number) => void;
  /** Editor tabs only — a preview tab (see editorState.ts's TabKind) isn't "a file open
   *  for editing" in the sense Ctrl+P callers care about. */
  getOpenTabPaths: () => string[];
  /** アクティブグループのエディタータブの path (デバッグの「アクティブファイルを実行」)。無ければ null */
  getActivePath: () => string | null;
  showSearchPanel: () => void;
}

/** マウント順の全 FilesTab (デバッグビューが同じ root のエディターを探すため)。 */
export function getFilesTabs(): FilesTabHandle[] {
  return [...handles.values()];
}

const handles = new Map<string, FilesTabHandle>(); // insertion order = mount order
const touchedAt = new Map<string, number>();

export function registerFilesTab(handle: FilesTabHandle): void {
  handles.set(handle.id, handle);
}

export function unregisterFilesTab(id: string): void {
  handles.delete(id);
  touchedAt.delete(id);
}

export function touchFilesTab(id: string): void {
  touchedAt.set(id, Date.now());
}

/**
 * Most recently touched visible FilesTab, else the first visible one.
 *
 * `root` を渡すと、その worktree の FilesTab に限る。別々の worktree のタイルが並ぶので、
 * 呼び出し側は「いまフォーカスのある worktree」を渡す — 渡さないと、Git パネルや
 * チャットにいるときの Ctrl+P が、最後にファイルを触った別の worktree で開く。
 */
export function getActiveFilesTab(root?: string | null): FilesTabHandle | null {
  let best: FilesTabHandle | null = null;
  let bestTouched = -1;
  for (const handle of handles.values()) {
    if (!handle.isVisible()) continue;
    if (root != null && handle.root !== root) continue;
    const touched = touchedAt.get(handle.id) ?? 0;
    if (best === null || touched > bestTouched) {
      best = handle;
      bestTouched = touched;
    }
  }
  return best;
}
