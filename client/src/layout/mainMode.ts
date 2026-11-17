import { useMonitorView } from './monitorViewStore';
import { useTimelineView } from './timelineViewStore';
import { useVncView } from './vncViewStore';
import { leaveWorkspaces } from './workspacesStore';

/**
 * main 領域のモード切替 (VNC / ターミナルモニター / タイムライン) を 1 か所に集約する。
 *
 * いずれも「ワークスペースを出していないときに main 全体を占める」ビューで互いに排他。
 * 入るときはワークスペースを離れる (出したままだと App 側の「ワークスペース優先」
 * effect が即座にモードを解除してしまう) → 他を OFF → 自分を ON の順。
 * ワークスペースの並びは残っていて、worktree を開くかタブを選べば戻る。
 * Rail のボタンとコマンドパレットの両方から呼ぶ。
 */

export function enterVnc(): void {
  leaveWorkspaces();
  useMonitorView.getState().setActive(false);
  useTimelineView.getState().setActive(false);
  useVncView.getState().setActive(true);
}

export function exitVnc(): void {
  useVncView.getState().setActive(false);
}

export function enterMonitor(): void {
  leaveWorkspaces();
  useVncView.getState().setActive(false);
  useTimelineView.getState().setActive(false);
  useMonitorView.getState().setActive(true);
}

export function exitMonitor(): void {
  useMonitorView.getState().setActive(false);
}

export function enterTimeline(): void {
  leaveWorkspaces();
  useVncView.getState().setActive(false);
  useMonitorView.getState().setActive(false);
  useTimelineView.getState().setActive(true);
}

export function exitTimeline(): void {
  useTimelineView.getState().setActive(false);
}
