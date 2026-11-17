import { useEffect } from 'react';
import { withFocusedFilesTab } from './focusedFilesTab';
import type { FilesTabHandle } from './registry';

/**
 * VS Code-style search hotkeys, window-wide while a workspace is on screen:
 *   Ctrl+P       → Quick Open (fuzzy file name search)
 *   Ctrl+Shift+F → text search panel in the target FilesTab
 * Captured before Monaco (which binds neither chord); plain Ctrl+F stays
 * Monaco's find. With a terminal focused the keys pass through to the shell,
 * and with no workspace on screen the browser defaults (print) stay intact.
 * The target is the focused tile's worktree; a tile showing another panel
 * (Git, agent, …) is switched to its files panel first (withFocusedFilesTab).
 */
export function useSearchHotkeys(openQuickOpen: (target: FilesTabHandle) => void): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const key = e.key.toLowerCase();
      const isQuickOpen = key === 'p' && !e.shiftKey;
      const isTextSearch = key === 'f' && e.shiftKey;
      if (!isQuickOpen && !isTextSearch) return;
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      const handled = withFocusedFilesTab((tab) => {
        if (isQuickOpen) openQuickOpen(tab);
        else tab.showSearchPanel();
      });
      if (!handled) return;
      e.preventDefault(); // suppress Chrome's print dialog for Ctrl+P
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [openQuickOpen]);
}
