// 1 グループ分のタブ列。ファイル / ターミナル / エージェントの全タブパネルが使う
// 共通部品で、**タブの中身が何かを知らない** — 呼び出し側が各タブの見た目
// (アイコン・名前・バッジ) を TabStripItem に詰めて渡し、右端のボタン群は children で差し込む。
//
// 常にグループ上部にインライン表示する (旧実装はタイルヘッダーへ createPortal して
// 1 段化していたが、グループ分割でグループごとにタブ列が必要になったため廃止)。
//
// タブ DnD: 各タブが draggable で、ドラッグ状態は tabDnd ストアが正
// (dataTransfer は Firefox 対策のダミー)。ストリップは挿入位置マーカー付きの
// ドロップ先 — 同一グループなら並べ替え、別グループなら移動になる
// (解決は呼び出し側)。受けられないドラッグ (accepts が false) では preventDefault を
// 呼ばないので、ブラウザーが不可カーソルを出す。

import { useRef, useState, type ReactNode } from 'react';
import { tabInsertionIndex } from '../../layout/dropZones';
import { useTabDnd, type TabDrag, type TabScope } from '../../layout/tabDnd';
import { middleClickAutoscrollGuard, middleClickClose } from '../editorTabs';

const TAB_DRAG_MIME = 'application/x-prontella-tab';

export interface TabStripItem {
  key: string;
  label: string;
  /** ホバー時のツールチップ。 */
  title?: string;
  /** 名前の前に出すアイコン。 */
  icon?: ReactNode;
  /** 名前の後ろに出す状態表示 (ステータスドット等)。 */
  badge?: ReactNode;
  /** 未保存マーク (●)。ホバー中は × に入れ替わる。 */
  dirty?: boolean;
  /** × ボタンのツールチップ。 */
  closeTitle: string;
  /** このタブの種類 (ドラッグに載る)。種類の混ざるタブ列 (ペイン) はタブごとに指定する。 */
  scope?: TabScope;
}

export default function TabStrip({
  scope,
  root,
  leafId,
  groupId,
  items,
  activeKey,
  accepts,
  onActivate,
  onClose,
  onDropTab,
  children,
}: {
  /** タブ列の既定の種類。タブごとの `item.scope` があればそちらが勝つ。 */
  scope?: TabScope;
  /** worktree パス (ドラッグに載る。受け側が自分の worktree と照合する)。 */
  root: string;
  leafId: string;
  groupId: string;
  items: TabStripItem[];
  activeKey: string | null;
  /** このストリップが受けるドラッグか。 */
  accepts: (drag: TabDrag) => boolean;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  /** ストリップへのドロップ。index はドラッグ元タブ込みの並びに対する挿入位置。 */
  onDropTab: (index: number, drag: TabDrag) => void;
  /** 右端に固定するボタン群 (新規・分割・均等割り等)。 */
  children?: ReactNode;
}) {
  const drag = useTabDnd((s) => s.drag);
  const dndStart = useTabDnd((s) => s.start);
  const dndEnd = useTabDnd((s) => s.end);
  const stripRef = useRef<HTMLDivElement>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [markerX, setMarkerX] = useState<number | null>(null);

  const clearMarker = () => {
    setDropIndex(null);
    setMarkerX(null);
  };

  const computeInsertion = (clientX: number): { index: number; x: number } | null => {
    const strip = stripRef.current;
    if (!strip) return null;
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('.editor-tab'));
    const mids = tabs.map((el) => {
      const r = el.getBoundingClientRect();
      return r.left + r.width / 2;
    });
    const index = tabInsertionIndex(mids, clientX);
    const stripRect = strip.getBoundingClientRect();
    const clientEdge =
      index < tabs.length
        ? tabs[index].getBoundingClientRect().left - 2
        : tabs.length > 0
          ? tabs[tabs.length - 1].getBoundingClientRect().right + 2
          : stripRect.left + 4;
    return { index, x: clientEdge - stripRect.left + strip.scrollLeft };
  };

  const onStripDragOver = (e: React.DragEvent) => {
    if (!drag || !accepts(drag)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const ins = computeInsertion(e.clientX);
    if (!ins) return;
    setDropIndex((prev) => (prev === ins.index ? prev : ins.index));
    setMarkerX((prev) => (prev === ins.x ? prev : ins.x));
  };

  const onStripDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const d = drag;
    const index = dropIndex ?? computeInsertion(e.clientX)?.index ?? null;
    clearMarker();
    dndEnd();
    if (d && accepts(d) && index !== null) onDropTab(index, d);
  };

  return (
    <div className="editor-tabs">
      <div
        className="editor-tabs-strip"
        ref={stripRef}
        {...middleClickAutoscrollGuard}
        onDragOver={onStripDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clearMarker();
        }}
        onDrop={onStripDrop}
      >
        {items.map((item) => {
          const tabScope = item.scope ?? scope;
          const dragging =
            drag !== null &&
            drag.scope === tabScope &&
            drag.root === root &&
            drag.key === item.key &&
            drag.sourceGroupId === groupId &&
            drag.sourceLeafId === leafId;
          return (
            <div
              key={item.key}
              className={`editor-tab ${activeKey === item.key ? 'active' : ''} ${dragging ? 'dragging' : ''}`}
              title={item.title}
              draggable={tabScope !== undefined}
              onDragStart={(e) => {
                if (!tabScope) return;
                // dragover 中は getData が読めない (protected mode) ため値は使わないが、
                // Firefox はデータ 0 個だとドラッグ自体を開始しない。
                // 型は独自 MIME にする。text/plain だと、タブを受けないパネルのエディター
                // (Monaco) が「テキストのドロップ」として拾い、本文にキーを挿入してしまう
                e.dataTransfer.setData(TAB_DRAG_MIME, item.key);
                e.dataTransfer.effectAllowed = 'move';
                dndStart({
                  scope: tabScope,
                  root,
                  sourceLeafId: leafId,
                  sourceGroupId: groupId,
                  key: item.key,
                });
              }}
              onDragEnd={() => {
                // drop の成否に関わらず dragend は必ず発火する (Esc 中断含む) —
                // ストアの残留はここで確実に防ぐ
                clearMarker();
                dndEnd();
              }}
              onClick={() => onActivate(item.key)}
              {...middleClickClose(() => onClose(item.key))}
            >
              {item.icon}
              <span className="editor-tab-name">{item.label}</span>
              {item.badge}
              <span className="editor-tab-actions">
                {item.dirty && <span className="editor-tab-dirty">●</span>}
                <button
                  className="editor-tab-close"
                  title={item.closeTitle}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(item.key);
                  }}
                >
                  <span className="codicon codicon-close" />
                </button>
              </span>
            </div>
          );
        })}
        {markerX !== null && (
          <div className="editor-tab-insert-marker" style={{ left: `${markerX}px` }} />
        )}
      </div>
      {children}
    </div>
  );
}
