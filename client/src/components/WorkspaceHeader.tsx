// ワークスペースのヘッダー: 左にワークスペースのタブ (切り替え・追加・名前の変更・閉じる)、
// 右に表示中のワークスペースへの操作。worktree ごとの見出しは無い — どの worktree かは
// タイルのヘッダーが示す。

import { useState } from 'react';
import { useT } from '../i18n';
import { equalize, leaves, paneSessionIds } from '../layout/tileTree';
import {
  activeWorkspace,
  focusedOwner,
  renameWorkspace,
  updateTree,
  type Workspace,
} from '../layout/workspaces';
import {
  applyDoc,
  closeWorkspace,
  createWorkspace,
  switchWorkspace,
  useWorkspaces,
} from '../layout/workspacesStore';
import { findTileWorktree, useDeck } from '../store';
import type { AgentStatus, TerminalSession } from '../types';
import { useConfirm } from './ConfirmDialog';
import OpenInEditorButton from './OpenInEditorButton';
import StatusBadge from './StatusBadge';

/**
 * タブに出す印: そのワークスペースのどこかでエージェントが入力待ち / 実行中か。
 * 裏のワークスペースで起きたことに気づけるようにする (入力待ちを優先)。それ以外の状態は
 * 出さない — 何も起きていないタブは静かにしておく。
 */
function attentionOf(ws: Workspace, live: Map<string, TerminalSession>): AgentStatus | null {
  let busy = false;
  for (const leaf of leaves(ws.root)) {
    for (const id of [...leaf.sessions, ...paneSessionIds(leaf)]) {
      const status = live.get(id)?.status;
      if (status === 'waiting') return 'waiting';
      if (status === 'busy') busy = true;
    }
  }
  return busy ? 'busy' : null;
}

export default function WorkspaceHeader({ sessions }: { sessions: TerminalSession[] | null }) {
  const t = useT();
  const doc = useWorkspaces((s) => s.doc);
  const repos = useDeck((s) => s.repos);
  const { confirm, dialog } = useConfirm();
  // 名前を変えているタブ (入力中の文字は、確定するまで文書へ書かない)
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);

  const active = activeWorkspace(doc);
  const live = new Map((sessions ?? []).map((s) => [s.id, s]));
  const focused = focusedOwner(doc);
  const focusedHit = focused ? findTileWorktree(repos, focused) : null;

  const commitRename = () => {
    if (!editing) return;
    const { id, value } = editing;
    setEditing(null);
    applyDoc((d) => renameWorkspace(d, id, value));
  };

  const close = async (ws: Workspace) => {
    // 空のワークスペースは、閉じても失うものが無い
    if (ws.root !== null) {
      // 保存していない編集があるか (ファイルタブの ● と同じ印。裏のワークスペースでも
      // 一度出していれば DOM にある)
      const dirty = document.querySelector(`[data-workspace="${ws.id}"] .editor-tab-dirty`) !== null;
      const ok = await confirm({
        title: t('workspace.closeTitle'),
        message: t(dirty ? 'workspace.closeUnsavedMessage' : 'workspace.closeMessage', { name: ws.name }),
        confirmLabel: t('common.close'),
        severity: dirty ? 'danger' : undefined,
      });
      if (!ok) return;
    }
    closeWorkspace(ws.id);
  };

  return (
    <div className="ws-header">
      <div className="ws-tabs" role="tablist">
        {doc.workspaces.map((ws) => {
          const isActive = ws.id === doc.activeId;
          const attention = isActive ? null : attentionOf(ws, live);
          const isEditing = editing?.id === ws.id;
          return (
            <div
              key={ws.id}
              className={`ws-tab ${isActive ? 'active' : ''}`}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              title={isEditing ? undefined : t('workspace.tabHint')}
              onClick={() => switchWorkspace(ws.id)}
              onDoubleClick={() => setEditing({ id: ws.id, value: ws.name })}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return; // 入力欄や × の中のキーは奪わない
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  switchWorkspace(ws.id);
                } else if (e.key === 'F2') {
                  e.preventDefault();
                  setEditing({ id: ws.id, value: ws.name });
                }
              }}
            >
              {isEditing ? (
                <input
                  className="ws-tab-input"
                  value={editing.value}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setEditing({ id: ws.id, value: e.target.value })}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRename();
                    else if (e.key === 'Escape') setEditing(null);
                  }}
                />
              ) : (
                <span className="ws-tab-name">{ws.name}</span>
              )}
              {attention && <StatusBadge status={attention} dot />}
              {/* 最後の 1 つは閉じられない (ワークスペースは必ず 1 つある) */}
              {doc.workspaces.length > 1 && !isEditing && (
                <button
                  className="ws-tab-close"
                  title={t('workspace.close')}
                  onClick={(e) => {
                    e.stopPropagation();
                    void close(ws);
                  }}
                >
                  <span className="codicon codicon-close" />
                </button>
              )}
            </div>
          );
        })}
        <button className="icon-btn ws-tab-add" title={t('workspace.add')} onClick={createWorkspace}>
          <span className="codicon codicon-add" />
        </button>
      </div>
      <div className="ws-header-actions">
        {/* フォーカスのあるタイルの worktree をエディターで開く */}
        {focusedHit && (
          <OpenInEditorButton
            dir={focusedHit.worktree.path}
            label={`${focusedHit.repo.name} / ${focusedHit.worktree.branch ?? focusedHit.worktree.head}`}
          />
        )}
        <button
          className="icon-btn layout-equalize"
          title={t('wt.equalizeLayout')}
          disabled={active.root === null}
          onClick={() => applyDoc((d) => updateTree(d, d.activeId, (root) => root && equalize(root)))}
        >
          <span className="codicon codicon-layout" />
        </button>
      </div>
      {dialog}
    </div>
  );
}
