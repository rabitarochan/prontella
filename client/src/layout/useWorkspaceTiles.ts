// ワークスペース 1 つぶんのタイルの操作 (TileActions) を、ワークスペースの文書の上に組む。
//
// 木の規則は tileTree.ts / workspaces.ts の純関数。ここは「どの関数をどの順で当てるか」と、
// セッションの作成・終了 (サーバーへの要求) や確認ダイアログといった副作用を受け持つ。
// 書き換えは必ず applyDoc の中で、その時点の文書から計算する — 描画に届いていない直前の
// 更新 (養子縁組など) を、古い木で上書きしないため。

import { useMemo, useRef } from 'react';
import { useT } from '../i18n';
import type { TerminalSession } from '../types';
import { createAgentIn, createTerminalIn, killSession, resumeConversationIn } from './allSessions';
import type { TileActions } from './tileActions';
import {
  equalize as equalizeTree,
  findLeaf,
  isMaximized,
  maximizeLeaf,
  moveLeaf,
  normalize,
  paneSessionIds,
  removePaneSession,
  removeSession,
  restoreAll,
  setPaneOpen as setPaneOpenIn,
  setPaneSize,
  setSizes,
  splitLeaf,
  swapLeaves,
  toggleMinimize,
  updateLeaf,
  type SessionOwner,
  type TileLayout,
  type TileNode,
} from './tileTree';
import {
  claimSession,
  closeLeaf,
  findWorkspace,
  focusedLeaf,
  focusLeaf as focusLeafIn,
  updateTree,
  updateWorkspace,
  type WorkspacesDoc,
} from './workspaces';
import {
  adoptPending,
  applyDoc,
  dropWorktreeTile,
  getDoc,
  holdAdoption,
  useWorkspaces,
} from './workspacesStore';

export function useWorkspaceTiles(workspaceId: string, sessions: TerminalSession[] | null): TileActions {
  const t = useT();
  const root = useWorkspaces((s) => findWorkspace(s.doc, workspaceId)?.root ?? null);
  // 保存してある id が木に無いとき (閉じた直後など) は先頭のタイルを指す
  const focusedLeafId = useWorkspaces((s) => {
    const ws = findWorkspace(s.doc, workspaceId);
    return ws ? (focusedLeaf(ws)?.id ?? null) : null;
  });
  const layout = useMemo<TileLayout>(() => ({ version: 2, root }), [root]);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const tRef = useRef(t);
  tRef.current = t;

  // 操作そのものは描画をまたいで同じもの (文書は呼ばれたときに読む)
  const ops = useMemo(() => {
    const current = () => findWorkspace(getDoc(), workspaceId);
    const isAlive = (id: string) => sessionsRef.current?.some((s) => s.id === id) ?? false;

    /** 木を書き換える。fn が同じ木を返したら何もしない。並びが変わりうるので normalize を通す。 */
    const treeOf =
      (fn: (root: TileNode) => TileNode | null) =>
      (doc: WorkspacesDoc): WorkspacesDoc =>
        updateTree(doc, workspaceId, (r) => {
          if (!r) return r;
          const next = fn(r);
          return next === r ? r : normalize(next);
        });
    /** tileTree の「レイアウト → レイアウト」の関数をそのまま当てる (ペインやセッションの操作)。 */
    const layoutOf =
      (fn: (layout: TileLayout) => TileLayout) =>
      (doc: WorkspacesDoc): WorkspacesDoc =>
        updateTree(doc, workspaceId, (r) => fn({ version: 2, root: r }).root);
    const focusOf = (leafId: string) => (doc: WorkspacesDoc) => focusLeafIn(doc, workspaceId, leafId);

    /**
     * 新しく作ったセッションを `owner` のものにして、タブを前面に出す。
     * 「足す」ではなく「移す」: サーバーは作成の応答より先に一覧の更新を配るので、ここへ
     * 来た時点で養子縁組が既にどこかへ入れていることがある (claimSession)。そのときも
     * 作ったタブが前面に出るよう、アクティブなタブは別に指定する。
     */
    const claim = (owner: SessionOwner) => (session: TerminalSession) =>
      applyDoc((doc) => {
        const claimed = claimSession(doc, workspaceId, session.id, owner);
        if (owner.pane) return claimed;
        return updateTree(claimed, workspaceId, (r) =>
          r &&
          updateLeaf(r, owner.leafId, (l) =>
            l.sessions.includes(session.id) && l.activeSession !== session.id
              ? { ...l, activeSession: session.id }
              : l,
          ),
        );
      });

    /** 作る先のタイル: 指定したタイル、無ければフォーカスのあるタイル。 */
    const targetLeaf = (leafId?: string) => {
      const ws = current();
      if (!ws) return null;
      return (leafId ? findLeaf(ws.root, leafId) : null) ?? focusedLeaf(ws);
    };

    /**
     * worktree `cwd` にセッションを作って、`owner` のものにする。作っている間は、その
     * worktree の養子縁組を止めておく (holdAdoption — 作ったセッションが、名乗る前に
     * 別の場所へ一度入るのを防ぐ)。
     */
    const createFor = async (
      cwd: string,
      owner: SessionOwner,
      create: (place: (s: TerminalSession) => void) => Promise<unknown>,
    ) => {
      const release = holdAdoption(cwd);
      try {
        await create((session) => {
          claim(owner)(session);
          release();
        });
      } finally {
        release(); // 作成に失敗しても、止めたままにしない
      }
    };

    const open = async (view: 'term' | 'cli' | 'chat', leafId: string | undefined, create: (cwd: string, place: (s: TerminalSession) => void) => Promise<unknown>) => {
      const target = targetLeaf(leafId);
      if (!target) return;
      // 先に行き先のタイルをそのビューにしてフォーカスを移す (作ったものがすぐ見えるように)
      applyDoc((doc) =>
        focusOf(target.id)(treeOf((r) => updateLeaf(r, target.id, (l) => (l.view === view ? l : { ...l, view })))(doc)),
      );
      await createFor(target.root, { leafId: target.id }, (place) => create(target.root, place));
    };

    const actions: Omit<TileActions, 'layout' | 'focusedLeafId'> = {
      focusLeaf: (leafId) => applyDoc(focusOf(leafId)),

      split: (leafId, dir) =>
        applyDoc((doc) => {
          const ws = findWorkspace(doc, workspaceId);
          if (!ws?.root) return doc;
          const result = splitLeaf(ws.root, leafId, dir, 'term');
          const newLeafId = result.newLeafId;
          if (!newLeafId) return doc;
          return updateWorkspace(doc, workspaceId, (w) => ({
            ...w,
            root: normalize(result.root),
            focusedLeafId: newLeafId,
          }));
        }),

      close: async (leafId) => {
        const target = findLeaf(current()?.root ?? null, leafId);
        if (!target) return;
        // ペインはタイルの一部。タイルを閉じれば、ペインに置いたセッションも一緒に終わる
        const alive = [...target.sessions, ...paneSessionIds(target)].filter(isAlive);
        if (alive.length > 0) {
          if (!confirm(tRef.current('tile.closeSessionsConfirm', { n: alive.length }))) return;
          for (const id of alive) await killSession(id);
        }
        applyDoc((doc) => closeLeaf(doc, workspaceId, leafId));
      },

      setView: (leafId, view) => {
        applyDoc((doc) =>
          focusOf(leafId)(treeOf((r) => updateLeaf(r, leafId, (l) => (l.view === view ? l : { ...l, view })))(doc)),
        );
        // エージェントのビューにしたタイルは、その worktree の「どのタイルにも入れずに
        // 待たせていたエージェントのセッション」の受け皿になる。切り替えた瞬間に入れる
        // (入れないと、セッション一覧が次に変わるまでタブが出ない)
        adoptPending();
      },

      setActiveSession: (leafId, sessionId) =>
        applyDoc(
          treeOf((r) => {
            const leaf = findLeaf(r, leafId);
            if (!leaf || leaf.activeSession === sessionId) return r;
            return updateLeaf(r, leafId, (l) => ({ ...l, activeSession: sessionId }));
          }),
        ),

      closeSessionTab: async (leafId, sessionId) => {
        if (isAlive(sessionId)) await killSession(sessionId);
        applyDoc(treeOf((r) => removeSession(r, leafId, sessionId)));
      },

      openTerminal: (run, leafId, view = 'term') =>
        open(view, leafId, (cwd, place) => createTerminalIn(cwd, run, place)),

      openChat: (leafId, resume) => open('chat', leafId, (cwd, place) => createAgentIn(cwd, place, resume)),

      move: (srcId, targetId, zone) =>
        applyDoc((doc) => {
          const ws = findWorkspace(doc, workspaceId);
          if (!ws?.root || srcId === targetId) return doc;
          // 自分の木に無いタイルは動かせない (通すとフォーカスが存在しないタイルを指す)
          if (!findLeaf(ws.root, srcId) || !findLeaf(ws.root, targetId)) return doc;
          const next =
            zone === 'center'
              ? swapLeaves(ws.root, srcId, targetId)
              : moveLeaf(
                  ws.root,
                  srcId,
                  targetId,
                  zone === 'left' || zone === 'right' ? 'row' : 'column',
                  zone === 'left' || zone === 'top',
                );
          return updateWorkspace(doc, workspaceId, (w) => ({ ...w, root: normalize(next), focusedLeafId: srcId }));
        }),

      dropWorktree: (owner, targetLeafId, zone) => dropWorktreeTile(workspaceId, owner, targetLeafId, zone),

      applySizes: (splitId, sizes) =>
        applyDoc(layoutOf((l) => (l.root ? { ...l, root: setSizes(l.root, splitId, sizes) } : l))),

      minimize: (leafId) => applyDoc(treeOf((r) => toggleMinimize(r, leafId))),

      toggleMaximize: (leafId) =>
        applyDoc((doc) =>
          focusOf(leafId)(treeOf((r) => (isMaximized(r, leafId) ? restoreAll(r) : maximizeLeaf(r, leafId)))(doc)),
        ),

      equalize: () => applyDoc(treeOf((r) => equalizeTree(r))),

      setPaneOpen: (leafId, side, isOpen) => applyDoc(layoutOf((l) => setPaneOpenIn(l, leafId, side, isOpen))),

      togglePane: (leafId, side) =>
        applyDoc(
          layoutOf((l) => {
            const leaf = findLeaf(l.root, leafId);
            return leaf ? setPaneOpenIn(l, leafId, side, !leaf.panes[side].open) : l;
          }),
        ),

      resizePane: (leafId, side, size) => applyDoc(layoutOf((l) => setPaneSize(l, leafId, side, size))),

      moveSession: (sessionId, target, opts) =>
        applyDoc((doc) => focusOf(target.leafId)(claimSession(doc, workspaceId, sessionId, target, opts))),

      closePaneSession: async (leafId, side, sessionId) => {
        if (isAlive(sessionId)) await killSession(sessionId);
        applyDoc(layoutOf((l) => removePaneSession(l, leafId, side, sessionId)));
      },

      openTerminalInPane: async (leafId, side, run) => {
        const leaf = findLeaf(current()?.root ?? null, leafId);
        if (!leaf) return;
        applyDoc(layoutOf((l) => setPaneOpenIn(l, leafId, side, true)));
        await createFor(leaf.root, { leafId, pane: side }, (place) => createTerminalIn(leaf.root, run, place));
      },

      openChatInPane: async (leafId, side, resume) => {
        const leaf = findLeaf(current()?.root ?? null, leafId);
        if (!leaf) return;
        applyDoc(layoutOf((l) => setPaneOpenIn(l, leafId, side, true)));
        await createFor(leaf.root, { leafId, pane: side }, (place) => createAgentIn(leaf.root, place, resume));
      },

      resumeInPane: async (leafId, side, as, sessionId) => {
        const leaf = findLeaf(current()?.root ?? null, leafId);
        if (!leaf) return;
        applyDoc(layoutOf((l) => setPaneOpenIn(l, leafId, side, true)));
        await createFor(leaf.root, { leafId, pane: side }, (place) =>
          resumeConversationIn(leaf.root, as, sessionId, place),
        );
      },
    };
    return actions;
  }, [workspaceId]);

  return useMemo(() => ({ layout, focusedLeafId, ...ops }), [layout, focusedLeafId, ops]);
}
