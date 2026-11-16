// エディターグループツリー + アクティブグループの状態ホルダー。実体は全タブパネル
// 共通の layout/useTabGroups.ts で、ここはタブの型 (OpenTabRef) を固定するだけ。
// 木の変換は editorGroups.ts の純関数で行う。

import type { LeafEditorState, OpenTabRef } from '../../editorState';
import { useTabGroups } from '../../layout/useTabGroups';

export function useEditorGroups(initial: LeafEditorState | null) {
  return useTabGroups<OpenTabRef>(initial);
}

export type EditorGroupsApi = ReturnType<typeof useEditorGroups>;
