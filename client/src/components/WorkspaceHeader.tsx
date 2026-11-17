// ワークスペースのヘッダー: 左にワークスペースのタブ (切り替え・追加・名前の変更・閉じる)、
// 右に表示中のワークスペースへの操作。worktree ごとの見出しは無い — どの worktree かは
// タイルのヘッダーが示す。

import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import { equalize, leaves, paneSessionIds } from '../layout/tileTree';
import {
  activeWorkspace,
  focusedOwner,
  moveWorkspace,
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
import { findTileWorktree, useDeck, worktreeLabel } from '../store';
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

  // タブが多くて列がはみ出していても、表示中のタブは見える位置へ送る
  // (読み込み直後と、切り替え・追加・閉じたあと)
  const tabsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabsRef.current?.querySelector('.ws-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [doc.activeId, doc.workspaces.length]);

  // タブのドラッグ (並べ替え)。`over` は落とし先のタブと、その前 / 後ろのどちらへ入るか。
  // このヘッダーの中で始まって終わるので、ストアは持たない。ほかのドラッグ (一覧の
  // worktree・タイル・ファイルのタブ) がタブの上を通っても、`drag` が無いので受けない
  const [drag, setDrag] = useState<{ id: string; over: string | null; before: boolean } | null>(null);
  /** ポインターがタブの左半分にあれば「前へ」。 */
  const isBefore = (e: React.DragEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX < rect.left + rect.width / 2;
  };

  const commitRename = () => {
    if (!editing) return;
    const { id, value } = editing;
    setEditing(null);
    applyDoc((d) => renameWorkspace(d, id, value));
  };

  const close = async (ws: Workspace) => {
    // タイルがあるときだけ確かめる。閉じても、タイルは取っておかれる (同じ worktree を
    // 開けば、開いていたファイルも未保存の編集も戻る) — 失われるのは、このワークスペースに
    // どの worktree をどう並べていたか、だけ
    if (ws.root !== null) {
      const ok = await confirm({
        title: t('workspace.closeTitle'),
        message: t('workspace.closeMessage', { name: ws.name }),
        confirmLabel: t('common.close'),
      });
      if (!ok) return;
    }
    closeWorkspace(ws.id);
  };

  return (
    <div className="ws-header">
      {/* 「+」はタブ列 (横にスクロールする) の外に置く。中に入れると、タブがはみ出した
          とたんに押せなくなる */}
      <div className="ws-tabs-wrap">
        <div
          className="ws-tabs"
          role="tablist"
          ref={tabsRef}
          onDragLeave={(e) => {
            // タブ列の外へ出たら、落とし先の印を消す (タブからタブへ移るあいだは消さない)
            if (drag?.over && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDrag({ ...drag, over: null });
            }
          }}
        >
          {doc.workspaces.map((ws) => {
            const isActive = ws.id === doc.activeId;
            const attention = isActive ? null : attentionOf(ws, live);
            const isEditing = editing?.id === ws.id;
            const dropMark =
              drag && drag.over === ws.id && drag.id !== ws.id ? (drag.before ? 'drop-before' : 'drop-after') : '';
            return (
              <div
                key={ws.id}
                className={`ws-tab ${isActive ? 'active' : ''} ${drag?.id === ws.id ? 'dragging' : ''} ${dropMark}`}
                role="tab"
                aria-selected={isActive}
                tabIndex={0}
                title={isEditing ? undefined : `${ws.name} — ${t('workspace.tabHint')}`}
                // ドラッグで左右に並べ替える (名前の変更中は、文字の選択を優先する)
                draggable={!isEditing && doc.workspaces.length > 1}
                onDragStart={(e) => {
                  // dragover 中は getData が読めないので値は使わないが、Firefox はデータが
                  // 無いとドラッグ自体を始めない
                  e.dataTransfer.setData('text/plain', ws.id);
                  e.dataTransfer.effectAllowed = 'move';
                  setDrag({ id: ws.id, over: null, before: false });
                }}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const before = isBefore(e);
                  if (drag.over !== ws.id || drag.before !== before) setDrag({ ...drag, over: ws.id, before });
                }}
                onDrop={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  const before = isBefore(e);
                  applyDoc((d) => moveWorkspace(d, drag.id, ws.id, before));
                  setDrag(null);
                }}
                onDragEnd={() => setDrag(null)}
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
                    onDoubleClick={(e) => e.stopPropagation()}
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
                {/* 最後の 1 つは閉じられない (ワークスペースは必ず 1 つある)。
                    閉じるのは 1 打目だけ: 連打の 2 打目以降 (detail > 1) は捨てる。閉じると
                    右隣のタブが同じ場所へ詰まるので、捨てないと × のダブルクリックで隣まで
                    閉じる (空のワークスペースは確認なしで消える。実測 4/4)。キーボードで
                    押したときは detail が 0。× の上のダブルクリックは、名前の変更にもしない */}
                {doc.workspaces.length > 1 && !isEditing && (
                  <button
                    className="ws-tab-close"
                    title={t('workspace.close')}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (e.detail > 1) return;
                      void close(ws);
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <span className="codicon codicon-close" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button className="icon-btn ws-tab-add" title={t('workspace.add')} onClick={createWorkspace}>
          <span className="codicon codicon-add" />
        </button>
      </div>
      <div className="ws-header-actions">
        {/* フォーカスのあるタイルの worktree をエディターで開く */}
        {focusedHit && (
          <OpenInEditorButton
            dir={focusedHit.worktree.path}
            label={worktreeLabel(focusedHit.repo, focusedHit.worktree)}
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
