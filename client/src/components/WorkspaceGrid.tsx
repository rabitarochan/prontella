// 並べて開いた worktree 画面のグリッド。左の一覧で worktree をクリックすると画面が足され、
// ドラッグすると落とした場所へ入る (配置の木と操作は layout/workspaceTree.ts と store)。
//
// 描き方は TileGrid と同じ 2 層:
// - ジオメトリの層: 分割の木を Group / Panel / Separator に写したもの。並びが変わるたびに
//   自由に作り直される。
// - 中身の層: worktree 画面 (WorktreeView) を、worktree のパスごとに 1 つある安定 host へ
//   ポータルで描く。画面を足す・閉じる・動かす操作は host の付け替え (appendChild) に
//   しかならないので、ほかの画面の中身 (ターミナルの接続・Monaco・diff のタブ) は
//   作り直されない。

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { Group, Separator } from 'react-resizable-panels';
import { useT } from '../i18n';
import { zoneFromPoint } from '../layout/dropZones';
import { useWorkspaceDnd } from '../layout/workspaceDnd';
import {
  findWorkspaceLeaf,
  openWorktree,
  pruneWorkspace,
  workspaceLeaves,
  type WorkspaceDropZone,
  type WorkspaceLeaf,
  type WorkspaceNode,
} from '../layout/workspaceTree';
import { findSelection, useDeck } from '../store';
import SplitPanel, { panelId } from './SplitPanel';
import WorktreeView from './WorktreeView';

/** 境目のドラッグで worktree 画面を縮められる下限 (幅・高さ共通)。 */
const WORKSPACE_MIN_SIZE = '280px';

// 画面 1 つぶんの枠: 中身の host を取り込み、ドラッグ中は落とし先のオーバーレイを重ねる。
// モジュールトップレベルに置く (親の再レンダーで identity が変わると作り直される。
// pj-client-ui-state §1)。
function WorkspaceSlot({ leaf, host }: { leaf: WorkspaceLeaf; host: HTMLDivElement }) {
  const dragging = useWorkspaceDnd((s) => s.dragging);
  const dndEnd = useWorkspaceDnd((s) => s.end);
  const dropWorktree = useDeck((s) => s.dropWorktree);
  const [zone, setZone] = useState<WorkspaceDropZone | null>(null);
  // 自分自身の上には落とせない (落としても何も変わらない)
  const isDropTarget = dragging !== null && dragging.worktreePath !== leaf.worktreePath;

  // appendChild は同じ親の下でも一度切り離して挿し直し、フォーカスと選択を落とす。
  // 親が既に自分なら触らない (TilePane.adoptHost と同じ理由)。
  const adoptHost = useCallback(
    (el: HTMLDivElement | null) => {
      if (el && host.parentElement !== el) el.appendChild(host);
    },
    [host],
  );

  const zoneOf = (e: React.DragEvent): WorkspaceDropZone =>
    zoneFromPoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);

  return (
    <section className="ws-slot">
      <div className="ws-slot-body" ref={adoptHost} />
      {/* ドラッグ中だけ画面全体を覆う。全面で dragover を受けるので、下の xterm や Monaco が
          イベントを奪うことはない (タイルのドロップオーバーレイと同じ作りで、見た目も共用) */}
      {isDropTarget && (
        <div
          className="tile-drop-overlay"
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const z = zoneOf(e);
            setZone((prev) => (prev === z ? prev : z));
          }}
          onDragLeave={() => setZone(null)}
          onDrop={(e) => {
            e.preventDefault();
            const ref = dragging;
            const z = zone ?? zoneOf(e);
            setZone(null);
            dndEnd();
            if (ref) dropWorktree(ref, leaf.worktreePath, z);
          }}
        >
          {zone && <div className={`tile-drop-indicator zone-${zone}`} />}
        </div>
      )}
    </section>
  );
}

export default function WorkspaceGrid() {
  const repos = useDeck((s) => s.repos);
  const workspace = useDeck((s) => s.workspace);
  const selected = useDeck((s) => s.selected);
  const resizeWorkspace = useDeck((s) => s.resizeWorkspace);

  // 描くのは、いま一覧に存在する worktree の画面だけ (外で削除された worktree の画面が
  // 並びに残っていても、空の枠を出さない)。フォーカス中の worktree が並びに無いという
  // 食い違いは select() が必ず足すので起きないはずだが、起きても画面が出るよう補う。
  const root = useMemo(() => {
    const alive = pruneWorkspace(workspace, (leaf) => findSelection(repos, leaf) !== null);
    if (selected && findSelection(repos, selected) && !findWorkspaceLeaf(alive, selected.worktreePath)) {
      return openWorktree(alive, selected, null);
    }
    return alive;
  }, [workspace, repos, selected]);

  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const getHost = (worktreePath: string): HTMLDivElement => {
    let el = hostsRef.current.get(worktreePath);
    if (!el) {
      el = document.createElement('div');
      el.className = 'ws-host';
      hostsRef.current.set(worktreePath, el);
    }
    return el;
  };

  // ポータルの並びは木の順に依存させず、パスで安定させる。画面を動かして木の上の位置が
  // 入れ替わっても、ポータルの配列が同じ並びなら再調停で作り直される余地が無い
  // (TileGrid と同じ理由)。
  const all = workspaceLeaves(root)
    .slice()
    .sort((a, b) => a.worktreePath.localeCompare(b.worktreePath));
  const multiple = all.length > 1;

  // 閉じた画面の host を捨てる (ポータルは同じコミットで外れている)。
  useEffect(() => {
    const alive = new Set(all.map((l) => l.worktreePath));
    for (const [path, el] of hostsRef.current) {
      if (!alive.has(path)) {
        el.remove();
        hostsRef.current.delete(path);
      }
    }
  });

  const renderNode = (node: WorkspaceNode): JSX.Element => {
    // key: 1 画面だけのときは枠が木の根に直に置かれ、React 上の位置が画面をまたいで同じに
    // なる。key が無いと、その画面を別の worktree に入れ替えたとき同じ枠が使い回され、
    // 閉じた画面の空の host が (捨てられるまでの一瞬) 新しい画面の上に重なって残る。
    if (node.type === 'leaf') {
      return <WorkspaceSlot key={node.id} leaf={node} host={getHost(node.worktreePath)} />;
    }
    return (
      // 構造でキーする: 画面を足したり外したりすると Group ごと作り直され、サイズが木から
      // 読み直される (SplitPanel が defaultSize を凍結してよい理由でもある)。
      <Group
        key={`${node.id}:${node.children.map((c) => c.id).join(',')}`}
        orientation={node.dir === 'row' ? 'horizontal' : 'vertical'}
        className="ws-group"
        onLayoutChanged={(layout, meta) => {
          if (!meta.isUserInteraction) return;
          resizeWorkspace(
            node.id,
            node.children.map((c) => layout[panelId(c.id)] ?? 0),
          );
        }}
      >
        {node.children.map((child, i) => (
          <Fragment key={child.id}>
            {i > 0 && (
              <Separator className={`ws-separator ${node.dir === 'row' ? 'ws-separator-h' : 'ws-separator-v'}`} />
            )}
            <SplitPanel
              id={child.id}
              initialSize={`${node.sizes[i] ?? 100 / node.children.length}%`}
              // worktree 画面はヘッダーとタイルを丸ごと抱える。タイル 1 枚ぶんの既定の下限
              // (120px) まで縮むと、ヘッダーのボタンも押せなくなる
              minSize={WORKSPACE_MIN_SIZE}
              className="ws-panel"
            >
              {renderNode(child)}
            </SplitPanel>
          </Fragment>
        ))}
      </Group>
    );
  };

  return (
    <div className={`ws-grid ${multiple ? 'ws-multi' : ''}`}>
      {root && renderNode(root)}
      {all.map((leaf) => {
        const hit = findSelection(repos, leaf);
        if (!hit) return null;
        return createPortal(
          <WorktreeView
            repo={hit.repo}
            worktree={hit.worktree}
            focused={selected?.worktreePath === leaf.worktreePath}
          />,
          getHost(leaf.worktreePath),
          leaf.worktreePath,
        );
      })}
    </div>
  );
}

/**
 * ワークスペースを表示していないとき (デッキ / モニター / タイムライン) の落とし先。
 * 一覧から worktree をドラッグしているあいだだけメイン領域を覆い、落とすとその worktree を
 * 開く (クリックしたのと同じ)。
 */
export function WorkspaceOpenDropOverlay() {
  const t = useT();
  const dragging = useWorkspaceDnd((s) => s.dragging);
  const dndEnd = useWorkspaceDnd((s) => s.end);
  const select = useDeck((s) => s.select);
  const [over, setOver] = useState(false);
  if (!dragging) return null;
  return (
    <div
      className={`ws-open-drop ${over ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        dndEnd();
        select(dragging);
      }}
    >
      <span>{t('workspace.dropToOpen')}</span>
    </div>
  );
}
