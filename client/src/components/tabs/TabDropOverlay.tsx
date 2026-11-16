// タブ DnD のドロップ先オーバーレイ (グループ本文の 5 ゾーン)。全タブパネル共通。
//
// 受けられるドラッグの最中だけ本文全面を覆い、上下左右 = その方向へ分割作成 /
// 中央 = そのグループへ移動、のインジケーターを出す。全面で dragover を受けるので
// Monaco や xterm がイベントを奪うことはない (TilePane のタイル DnD と同じ作り)。
// 受けられないドラッグではオーバーレイ自体を出さない — 「落とせそうに見えて何も
// 起きない」を防ぐ。
//
// 親は position: relative であること (.editor-group-body / .term-group-body)。

import { useState } from 'react';
import { zoneFromPoint, type DropZone } from '../../layout/dropZones';
import { useTabDnd, type TabDrag } from '../../layout/tabDnd';

export default function TabDropOverlay({
  accepts,
  onDropZone,
}: {
  accepts: (drag: TabDrag) => boolean;
  onDropZone: (zone: DropZone, drag: TabDrag) => void;
}) {
  const drag = useTabDnd((s) => s.drag);
  const dndEnd = useTabDnd((s) => s.end);
  const [dropZone, setDropZone] = useState<DropZone | null>(null);

  if (drag === null || !accepts(drag)) return null;

  const zoneFromEvent = (e: React.DragEvent): DropZone =>
    zoneFromPoint(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);

  return (
    <div
      className="editor-drop-overlay"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const z = zoneFromEvent(e);
        setDropZone((prev) => (prev === z ? prev : z));
      }}
      onDragLeave={() => setDropZone(null)}
      onDrop={(e) => {
        e.preventDefault();
        const d = drag;
        const zone = dropZone ?? zoneFromEvent(e);
        setDropZone(null);
        dndEnd();
        onDropZone(zone, d);
      }}
    >
      {dropZone && <div className={`tile-drop-indicator zone-${dropZone}`} />}
    </div>
  );
}
