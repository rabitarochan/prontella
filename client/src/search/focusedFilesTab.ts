// 「いまフォーカスのある worktree のファイルビュー」を相手に何かする入口
// (Ctrl+P / Ctrl+Shift+F / コマンドパレットのファイル検索)。

import { getFocusedOwner, showFilesInFocusedTile } from '../layout/workspacesStore';
import { getActiveFilesTab, type FilesTabHandle } from './registry';

// パネルを切り替えてから、ファイルビューが描かれる (初めてなら mount される) のを待つ上限
const WAIT_MS = 1500;

/** ファイル検索の相手がいるか (= ワークスペースを出していて、フォーカスのあるタイルがある)。 */
export function hasFocusedWorktree(): boolean {
  return getFocusedOwner() !== null;
}

/**
 * フォーカスのあるタイルの worktree のファイルビューで `run` する。相手がいなければ false。
 *
 * その worktree のファイルビューが見えていなければ (タイルが Git やエージェントのパネルを
 * 出している)、フォーカスのあるタイルをファイルのパネルに切り替えてから呼ぶ。切り替えないと、
 * ファイルのパネル以外にいるあいだ Ctrl+P が何もしない — どころか、キーを握らないので
 * ブラウザーの印刷ダイアログが出る。開いたファイルを見せるにはどのみちファイルのパネルが
 * 要るので、検索を始めた時点で切り替える。
 */
export function withFocusedFilesTab(run: (tab: FilesTabHandle) => void): boolean {
  const root = getFocusedOwner()?.root;
  if (!root) return false;
  const visible = getActiveFilesTab(root);
  if (visible) {
    run(visible);
    return true;
  }
  showFilesInFocusedTile();
  const deadline = performance.now() + WAIT_MS;
  const tick = () => {
    const tab = getActiveFilesTab(root);
    if (tab) run(tab);
    else if (performance.now() < deadline) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
}
