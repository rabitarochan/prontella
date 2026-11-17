// タブグループツリー + アクティブグループの状態ホルダー (ファイル / ターミナル /
// エージェントの各パネルで共通)。木の変換は tabGroups.ts 系の純関数で行い、
// この hook は「root と activeGroupId を常に整合した 1 つの状態として持つ」ことと
// 「set と同期で ref を更新し、連続操作が stale な木を読まない」ことだけを担う
// (以前の useTileLayout.ts の layoutRef と同じ動機。ただしこちらは set 内で同期更新する —
// 1 つのユーザー操作で「木を読む → 変換 → set → 後始末」まで走るため)。

import { useCallback, useRef, useState } from 'react';
import { findLeafOf, leavesOf, newId } from './splitTree';
import type { TabGroupNodeOf, TabGroupOf, TabGroupsStateOf } from './tabGroups';

export interface TabGroupsHookState<T> {
  root: TabGroupNodeOf<T>;
  /** 常に root 内に存在するグループ id (set が保証する) */
  activeGroupId: string;
}

function initState<T>(initial: TabGroupsStateOf<T> | null): TabGroupsHookState<T> {
  if (initial) return { root: initial.groups, activeGroupId: initial.activeGroupId };
  const g: TabGroupOf<T> = { type: 'leaf', id: newId(), tabs: [], activeKey: null };
  return { root: g, activeGroupId: g.id };
}

export function useTabGroups<T>(initial: TabGroupsStateOf<T> | null) {
  const [state, setState] = useState<TabGroupsHookState<T>>(() => initState(initial));
  const stateRef = useRef(state);

  /** 木を差し替える。activate 指定 (存在すれば) > 現アクティブ (生存していれば) >
   *  先頭グループ、の順で activeGroupId の整合を取る。 */
  const set = useCallback((root: TabGroupNodeOf<T>, opts?: { activate?: string }) => {
    const prev = stateRef.current;
    const exists = (id: string) => findLeafOf<TabGroupOf<T>>(root, id) !== null;
    const activeGroupId =
      (opts?.activate && exists(opts.activate) ? opts.activate : null) ??
      (exists(prev.activeGroupId) ? prev.activeGroupId : leavesOf<TabGroupOf<T>>(root)[0].id);
    if (prev.root === root && prev.activeGroupId === activeGroupId) return;
    const next: TabGroupsHookState<T> = { root, activeGroupId };
    stateRef.current = next;
    setState(next);
  }, []);

  const setActiveGroup = useCallback((groupId: string) => {
    const prev = stateRef.current;
    if (prev.activeGroupId === groupId || !findLeafOf<TabGroupOf<T>>(prev.root, groupId)) return;
    const next: TabGroupsHookState<T> = { root: prev.root, activeGroupId: groupId };
    stateRef.current = next;
    setState(next);
  }, []);

  /** Worktree 切替 (root change) 用の全リセット。 */
  const reset = useCallback((nextInitial: TabGroupsStateOf<T> | null) => {
    const next = initState(nextInitial);
    stateRef.current = next;
    setState(next);
  }, []);

  return {
    root: state.root,
    activeGroupId: state.activeGroupId,
    stateRef,
    set,
    setActiveGroup,
    reset,
  };
}

export type TabGroupsApi<T> = ReturnType<typeof useTabGroups<T>>;
