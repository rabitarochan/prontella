// 1 グループ分のファイルタブ列。タブ列そのもの (並び・DnD・挿入位置マーカー・×) は
// 全タブパネル共通の TabStrip で、ここは**ファイルタブとしての見た目** (ファイル名・
// プレビュー印・未保存マーク) と、右端のファイル用ボタンを差し込むだけ。
//
// ドロップの解決 (同一グループ = 並べ替え、別グループ / 別 leaf = 移動) は
// コーディネーター (FilesTab) 側。

import { refKey } from '../../editorState';
import { useT } from '../../i18n';
import type { TabDrag } from '../../layout/tabDnd';
import { isMarkdownPath } from '../../markdown/paths';
import { basename } from '../editorTabs';
import TabStrip from '../tabs/TabStrip';
import type { EditorGroup } from './editorGroups';
import { isDirtyEntry, type FileEntry } from './useFileEntries';

export interface TabsBarCallbacks {
  onSwitchTab: (key: string) => void;
  onCloseTab: (key: string) => void;
  onOpenPreview: (path: string) => void;
  onSplit: () => void;
  onEqualize: () => void;
  /** ストリップへのドロップ。index はストリップ上の挿入位置 (ドラッグ元タブ込みの並びに対する)。 */
  onDropTab: (index: number, drag: TabDrag) => void;
}

/** ファイルパネルが受けるタブのドラッグ: 同じ worktree のファイルタブなら、別のタイルや
 *  ペインからでも受ける (パスは worktree 相対なので、別の worktree のものは受けない)。 */
export const acceptsFileTab =
  (root: string) =>
  (drag: TabDrag): boolean =>
    drag.scope === 'file' && drag.root === root;

export default function EditorTabsBar({
  root,
  leafId,
  group,
  entries,
  message,
  isActiveGroup,
  canEqualize,
  callbacks,
}: {
  /** worktree パス (タブのドラッグに載せる)。 */
  root: string;
  leafId: string;
  group: EditorGroup;
  entries: Record<string, FileEntry>;
  /** 保存結果等のメッセージ。アクティブグループのバーにだけ出す。 */
  message: string;
  isActiveGroup: boolean;
  /** グループが 2 つ以上あるか (1 つのときは均等割りが無意味なのでボタンを出さない)。 */
  canEqualize: boolean;
  callbacks: TabsBarCallbacks;
}) {
  const t = useT();

  const active = group.activeKey ? (entries[group.activeKey] ?? null) : null;
  const showEditorActions =
    active !== null &&
    active.kind !== 'preview' &&
    !active.error &&
    active.file !== null &&
    !active.file.binary &&
    !active.file.tooLarge;

  return (
    <TabStrip
      scope="file"
      root={root}
      leafId={leafId}
      groupId={group.id}
      items={group.tabs.map((ref) => {
        const key = refKey(ref);
        return {
          key,
          label: basename(ref.path),
          title: ref.kind === 'preview' ? t('files.previewTabTitle', { path: ref.path }) : ref.path,
          icon: ref.kind === 'preview' ? <span className="codicon codicon-preview" /> : undefined,
          dirty: isDirtyEntry(entries[key] ?? null),
          closeTitle: t('common.close'),
        };
      })}
      activeKey={group.activeKey}
      accepts={acceptsFileTab(root)}
      onActivate={callbacks.onSwitchTab}
      onClose={callbacks.onCloseTab}
      onDropTab={callbacks.onDropTab}
    >
      {/* 保存ボタンは廃止 (Ctrl+S で保存)。保存結果メッセージ・Markdown プレビュー・
          分割ボタンを右端に出す */}
      {isActiveGroup && message && <span className="editor-msg">{message}</span>}
      {showEditorActions && isMarkdownPath(active.path) && (
        <button
          className="icon-btn"
          onClick={() => callbacks.onOpenPreview(active.path)}
          title={t('files.openPreview')}
        >
          <span className="codicon codicon-open-preview" />
        </button>
      )}
      {canEqualize && (
        <button
          className="icon-btn"
          onClick={callbacks.onEqualize}
          title={t('files.equalizeGroupsTooltip')}
        >
          <span className="codicon codicon-layout" />
        </button>
      )}
      {group.activeKey !== null && (
        <button className="icon-btn" onClick={callbacks.onSplit} title={t('files.splitEditorTooltip')}>
          <span className="codicon codicon-split-horizontal" />
        </button>
      )}
    </TabStrip>
  );
}
