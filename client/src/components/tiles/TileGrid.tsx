import { Fragment, useEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { Group, Separator } from 'react-resizable-panels';
import { useT } from '../../i18n';
import type { ActiveRepo, TerminalSession, Worktree } from '../../types';
import type { TileActions } from '../../layout/tileActions';
import { collapsedExtent, isMaximized, leaves, type LeafNode, type TileNode } from '../../layout/tileTree';
import { useWorkspaceDnd } from '../../layout/workspaceDnd';
import { findTileWorktree, useDeck } from '../../store';
import SplitPanel, { panelId } from '../SplitPanel';
import TilePane from './TilePane';
import TileWorkspace from './TileWorkspace';

// タイルの worktree が一覧に見つからないときの中身 (保存してあった並びの worktree が、
// 開いていない間に削除された等)。モジュールトップレベルに置く (pj-client-ui-state §1)。
function MissingWorktree({ root }: { root: string }) {
  const t = useT();
  return (
    <div className="tile-note">
      <p>{t('tile.missingWorktree')}</p>
      <p className="tile-note-path">{root}</p>
    </div>
  );
}

// 空のワークスペース: 左の一覧から worktree を選ぶ (またはここへ落とす) よう案内する。
function EmptyWorkspace({ actions }: { actions: TileActions }) {
  const t = useT();
  const dragging = useWorkspaceDnd((s) => s.dragging);
  const dndEnd = useWorkspaceDnd((s) => s.end);
  const [over, setOver] = useState(false);
  return (
    <div
      className={`tile-note ws-empty ${dragging ? 'droppable' : ''} ${dragging && over ? 'over' : ''}`}
      onDragOver={(e) => {
        if (!dragging) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!dragging) return;
        e.preventDefault();
        setOver(false);
        dndEnd();
        actions.dropWorktree(dragging, null, 'center');
      }}
    >
      <p>{t('workspace.empty')}</p>
    </div>
  );
}

/**
 * ワークスペース 1 つぶんのタイルのグリッド。タイル 1 枚が worktree 1 つを持ち、別々の
 * worktree のタイルが同じグリッドに並ぶ。
 *
 * Two-layer rendering:
 * - Geometry layer: recursive Group/Panel/Separator + TilePane chrome. This
 *   layer is freely remounted when the tree structure changes.
 * - Content layer: one portal per leaf into a stable detached host div (kept
 *   in hostsRef). The portal's container and key never change for the life of
 *   a leaf, so the workspace (FilesTab / GitTab / TermPanel) is never
 *   remounted by splits or closes elsewhere — TilePane just re-appends the
 *   host DOM node.
 */
export default function TileGrid({
  sessions,
  actions,
  visible,
}: {
  /** 全 worktree のセッション。 */
  sessions: TerminalSession[] | null;
  actions: TileActions;
  /** このワークスペースが画面に出ているか (裏に回っていても、中身は生かしたまま)。 */
  visible: boolean;
}) {
  const repos = useDeck((s) => s.repos);
  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const getHost = (id: string): HTMLDivElement => {
    let el = hostsRef.current.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tile-host';
      // 入力欄の無いタイルへも、キーボードの入力先を移せるようにする (TilePane の focusInto)
      el.tabIndex = -1;
      hostsRef.current.set(id, el);
    }
    return el;
  };

  // タイルの worktree を、登録されている一覧から引く。
  //
  // 一度引けたものは覚えておき、一覧から消えても最後の内容で描き続ける。一覧は定期的に
  // 取り直していて、git の一時的な失敗でも worktree が空で返ってくる — そのたびにタイルの
  // 中身を外すと、ターミナルの接続も開いていた diff も未送信のチャットも失う。本当に
  // 削除された worktree のタイルは、削除の操作が閉じる (Sidebar)。外で削除された場合は
  // タイルが残るが、操作すれば失敗が出るので気づける — 黙って消すよりよい。
  const knownRef = useRef(new Map<string, { repo: ActiveRepo; worktree: Worktree }>());
  const resolve = (leaf: LeafNode) => {
    const hit = findTileWorktree(repos, leaf);
    if (hit) knownRef.current.set(leaf.id, hit);
    return hit ?? knownRef.current.get(leaf.id) ?? null;
  };

  const root = actions.layout.root;
  // ポータルの描画順は木の走査順に依存させず id で安定ソートする。DnD の
  // スワップ等で leaf の木上の位置が入れ替わっても、ポータル配列の並びが
  // 変わらなければ React の再調停でコンテンツが remount される余地がない
  // (実測: 並び替えを伴う再構成で Monaco が dispose → 再生成されていた)。
  const allLeaves = leaves(root).slice().sort((a, b) => a.id.localeCompare(b.id));
  const resolved = new Map(allLeaves.map((l) => [l.id, resolve(l)] as const));

  // Drop hosts whose leaf is gone (their portal unmounts in the same commit).
  useEffect(() => {
    const alive = new Set(allLeaves.map((l) => l.id));
    for (const [id, el] of hostsRef.current) {
      if (!alive.has(id)) {
        el.remove();
        hostsRef.current.delete(id);
        knownRef.current.delete(id);
      }
    }
  });

  const renderNode = (node: TileNode): JSX.Element => {
    if (node.type === 'leaf') {
      const hit = resolved.get(node.id) ?? null;
      return (
        <TilePane
          leaf={node}
          repo={hit?.repo ?? null}
          worktree={hit?.worktree ?? null}
          sessions={sessions}
          focused={actions.focusedLeafId === node.id}
          minimized={!!node.minimized}
          maximized={isMaximized(root, node.id)}
          actions={actions}
          host={getHost(node.id)}
        />
      );
    }
    const separatorClass =
      node.dir === 'row' ? 'pane-separator-h' : 'pane-separator-v';
    // 畳まれた子は px 固定、展開中の子は defaultSize を渡さず「残りを等分」で
    // 受け取らせる。px と % を兄弟で混ぜると既定レイアウトの正規化で両方が縮む。
    // ponytail: 畳んでいるあいだ、展開中の兄弟が 2 枚以上あるとその比率は等分に
    // なる (復元すれば木の sizes から戻る)。比率を保つには Group の実寸 px を
    // 測って % を自前計算するしかなく、それは display:none 下で 0 になる測定に
    // 依存する。実害が出たらそこで初めて測定込みの実装へ上げる。
    const extents = node.children.map((c) => collapsedExtent(c, node.dir));
    const anyCollapsed = extents.some((e) => e !== null);
    return (
      // Key by structure: adding/removing panels remounts the Group cleanly so
      // the sizes reapply from the tree (the single source of truth). This is
      // also why SplitPanel may freeze its defaultSize — see SplitPanel.tsx.
      <Group
        key={`${node.id}:${node.children.map((c) => c.id).join(',')}`}
        orientation={node.dir === 'row' ? 'horizontal' : 'vertical'}
        className="tile-group"
        onLayoutChanged={(layout, meta) => {
          if (!meta.isUserInteraction) return;
          // 畳んでいるあいだのドラッグは書き戻さない。木に残った畳む前の比率が
          // そのまま「復元したときのサイズ」になる (復元用の state を持たずに済む)。
          if (anyCollapsed) return;
          actions.applySizes(
            node.id,
            node.children.map((c) => layout[panelId(c.id)] ?? 0),
          );
        }}
      >
        {node.children.map((child, i) => (
          <Fragment key={child.id}>
            {i > 0 && <Separator className={`pane-separator ${separatorClass}`} />}
            <SplitPanel
              id={child.id}
              fixedPx={extents[i] ?? undefined}
              initialSize={
                extents[i] !== null || anyCollapsed
                  ? undefined
                  : `${node.sizes[i] ?? 100 / node.children.length}%`
              }
              className="tile-panel"
            >
              {renderNode(child)}
            </SplitPanel>
          </Fragment>
        ))}
      </Group>
    );
  };

  return (
    <div className="tile-grid">
      {root ? renderNode(root) : <EmptyWorkspace actions={actions} />}
      {allLeaves.map((leaf) => {
        const hit = resolved.get(leaf.id) ?? null;
        return createPortal(
          hit ? (
            <TileWorkspace
              leaf={leaf}
              repo={hit.repo}
              worktree={hit.worktree}
              sessions={sessions}
              actions={actions}
              visible={visible}
            />
          ) : (
            <MissingWorktree root={leaf.root} />
          ),
          getHost(leaf.id),
          leaf.id,
        );
      })}
    </div>
  );
}
