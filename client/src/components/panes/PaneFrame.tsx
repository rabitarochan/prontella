// 右ペイン / 下ペインの枠: タイルグリッドとの境目のリサイズハンドルと、中身の入れ物。
//
// タイルやエディターグループと違い react-resizable-panels を使わない。ペインは
// 「px で決まった幅 / 高さを持ち、残りを中央が取る」作りで、開閉は `display` の
// 切り替えだけにしたい — Group にパネルを足したり外したりすると Group ごと
// remount され (pj-client-ui-state §17b)、その中に置いたタイルグリッドまで巻き添えになる。
// flex の 1 項目として置けば、開閉もリサイズも中央の React の位置を動かさない。

import { useRef, useState, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { PANE_DEFAULT_SIZE, PANE_MIN_SIZE, type PaneSide } from '../../layout/tileTree';

/** ペインを広げても中央 (タイルグリッド) に残す最小の幅 / 高さ。 */
const CENTER_MIN: Record<PaneSide, number> = { right: 240, bottom: 160 };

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

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const parent = e.currentTarget.parentElement;
    if (!parent) return;
    e.preventDefault();
    // 以後の move / up は、ポインターがターミナルやエディターの上に出てもここへ届く
    e.currentTarget.setPointerCapture(e.pointerId);
    const extent = side === 'right' ? parent.clientWidth : parent.clientHeight;
    const max = Math.max(PANE_MIN_SIZE, extent - CENTER_MIN[side]);
    // 保存値が今のウィンドウより大きいこともある (CSS が表示を抑えている)。見えている
    // 大きさから始めないと、縮める方向の最初のドラッグが空振りする
    const from = Math.min(shown, max);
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
    onResize(drag.size);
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
