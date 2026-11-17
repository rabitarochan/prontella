// タイルの右ペイン / 下ペインの枠: ビューとの境目のリサイズハンドルと、中身の入れ物。
//
// タイルやエディターグループと違い react-resizable-panels を使わない。ペインは
// 「px で決まった幅 / 高さを持ち、残りを中央 (ビュー) が取る」作りで、開閉は `display` の
// 切り替えだけにしたい — Group にパネルを足したり外したりすると Group ごと
// remount され (pj-client-ui-state §17b)、その中に置いたビューまで巻き添えになる。
// flex の 1 項目として置けば、開閉もリサイズも中央の React の位置を動かさない。

import { useRef, useState, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { PANE_DEFAULT_SIZE, PANE_MIN_SIZE, type PaneSide } from '../../layout/tileTree';

/**
 * ペインを広げても中央 (タイルのビュー) に残す幅 / 高さ: この px、ただし「中央 + ペイン」の
 * 半分まで (狭いタイルでは半分ずつ)。styles.css の上限 (.side-pane-frame-*) と揃える。
 */
const CENTER_KEEP: Record<PaneSide, number> = { right: 320, bottom: 200 };

export default function PaneFrame({
  side,
  open,
  size,
  onResize,
  children,
}: {
  side: PaneSide;
  /** 閉じているあいだも中身はマウントしたまま隠す (PTY・会話・未保存の編集を生かす)。 */
  open: boolean;
  /** 幅 (right) / 高さ (bottom)。px。 */
  size: number;
  /** ドラッグを終えたときの新しいサイズ (ドラッグ中は呼ばない — 保存は 1 回でよい)。 */
  onResize: (size: number) => void;
  children: ReactNode;
}) {
  const t = useT();
  // ドラッグ中だけ手元の値で描く。保存 (レイアウトの更新) は離したときの 1 回
  const [dragSize, setDragSize] = useState<number | null>(null);
  const dragRef = useRef<{ start: number; from: number; max: number; size: number } | null>(null);
  const shown = dragSize ?? size;

  const posOf = (e: React.PointerEvent) => (side === 'right' ? e.clientX : e.clientY);
  const extentOf = (el: Element) => {
    const rect = el.getBoundingClientRect();
    return side === 'right' ? rect.width : rect.height;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 並びは [中央][このハンドル][ペインの枠] (下の JSX と、TileWorkspace での置き場)
    const center = e.currentTarget.previousElementSibling;
    const frame = e.currentTarget.nextElementSibling;
    if (!center || !frame) return;
    e.preventDefault();
    // 以後の move / up は、ポインターがターミナルやエディターの上に出てもここへ届く
    e.currentTarget.setPointerCapture(e.pointerId);
    // 始点も上限も**画面の実寸**から決める。保存値は今のウィンドウより大きいことがあり
    // (CSS が表示を抑えている)、保存値から始めると縮める方向の最初のドラッグが空振りする。
    // 上限を親の寸法から計算で出すのもやめた: 余白やハンドルの幅を引き忘れると CSS の
    // 上限とずれ、広げるつもりのドラッグが保存値を縮める (実測で 420 → 404)。
    // 「いまの大きさ + 中央がまだ譲れるぶん」なら、何を引くかを知らなくて済む。
    // (CSS の半分はハンドルの幅も含めて数えるので、こちらの上限のほうが数 px 大きい。
    // 大きいぶんには害がない — 表示は CSS が抑え、次のドラッグは実寸から始まる)
    const from = Math.round(extentOf(frame));
    const room = from + Math.floor(extentOf(center));
    const max = Math.max(PANE_MIN_SIZE, Math.floor(room - Math.min(CENTER_KEEP[side], room / 2)));
    dragRef.current = { start: posOf(e), from, max, size: from };
    setDragSize(from);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // ペインは右 / 下の端に付いているので、左 / 上へ動かすと大きくなる
    const next = Math.round(Math.min(drag.max, Math.max(PANE_MIN_SIZE, drag.from + (drag.start - posOf(e)))));
    drag.size = next;
    setDragSize(next);
  };

  const endDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragSize(null);
    // 押して離しただけなら保存しない (保存値を、いまのウィンドウに合わせた値で上書きしない)
    if (drag.size !== drag.from) onResize(drag.size);
  };

  return (
    <>
      <div
        className={`pane-resizer pane-resizer-${side} ${dragSize !== null ? 'active' : ''}`}
        hidden={!open}
        title={t('pane.resizeTooltip')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => onResize(PANE_DEFAULT_SIZE[side])}
      />
      <div
        className={`side-pane-frame side-pane-frame-${side}`}
        style={{ [side === 'right' ? 'width' : 'height']: `${shown}px`, display: open ? undefined : 'none' }}
      >
        {children}
      </div>
    </>
  );
}
