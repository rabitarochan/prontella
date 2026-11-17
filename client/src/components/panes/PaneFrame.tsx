// タイルの右ペイン / 下ペインの枠: ビューとの境目のリサイズハンドルと、中身の入れ物。
//
// タイルやエディターグループと違い react-resizable-panels を使わない。ペインは
// 「px で決まった幅 / 高さを持ち、残りを中央 (ビュー) が取る」作りで、開閉は `display` の
// 切り替えだけにしたい — Group にパネルを足したり外したりすると Group ごと
// remount され (pj-client-ui-state §17b)、その中に置いたビューまで巻き添えになる。
// flex の 1 項目として置けば、開閉もリサイズも中央の React の位置を動かさない。
//
// 大きさの上限と下限を決めるのは CSS (styles.css の .side-pane-frame-*) だけ。ここは
// 上限を計算しない: 同じ規則を 2 か所に書くと、ハンドルの幅や丸めのぶんだけ必ずずれ、
// ずれた側が保存値を壊す (下の endDrag の注記)。

import { useRef, useState, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { PANE_DEFAULT_SIZE, PANE_MIN_SIZE, type PaneSide } from '../../layout/tileTree';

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
  const dragRef = useRef<{ start: number; from: number; limit: number; size: number } | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const shown = dragSize ?? size;
  const prop = side === 'right' ? 'width' : 'height';

  const posOf = (e: React.PointerEvent) => (side === 'right' ? e.clientX : e.clientY);
  const extentOf = (el: Element) => {
    const rect = el.getBoundingClientRect();
    return side === 'right' ? rect.width : rect.height;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 並びは [中央][このハンドル][ペインの枠] (下の JSX と、TileWorkspace での置き場)
    const center = e.currentTarget.previousElementSibling;
    const frame = frameRef.current;
    if (!center || !frame) return;
    e.preventDefault();
    // 以後の move / up は、ポインターがターミナルやエディターの上に出てもここへ届く
    e.currentTarget.setPointerCapture(e.pointerId);
    // 始点は**画面の実寸**。保存値は今のタイルより大きいことがあり (CSS が表示を抑えている)、
    // 保存値から始めると縮める方向の最初のドラッグが空振りする。
    // `limit` は枠に入れる値の天井 (中央を全部もらったとき) で、見た目の上限ではない —
    // それより手前で CSS が止める。
    const from = Math.round(extentOf(frame));
    dragRef.current = { start: posOf(e), from, limit: from + Math.floor(extentOf(center)), size: from };
    setDragSize(from);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // ペインは右 / 下の端に付いているので、左 / 上へ動かすと大きくなる
    const next = Math.round(Math.min(drag.limit, Math.max(PANE_MIN_SIZE, drag.from + (drag.start - posOf(e)))));
    drag.size = next;
    setDragSize(next);
  };

  const endDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    // 保存するのは、離したときの**画面の実寸** (枠に入れた値ではない)。CSS が抑えたあとの
    // 大きさを保存すれば、上限をここで計算し直さなくて済む。計算していたときは CSS と
    // 3.5px ずれ、上限に張り付いた境目を広げる方向へ引くと保存値が縮んだ (430 → 274。
    // タイルを広げても戻らない)。実寸なら、張り付いたままのドラッグは「動いていない」になる。
    let actual = drag.from;
    const frame = frameRef.current;
    if (frame && drag.size !== drag.from) {
      // 最後の move がまだ描かれていなくても測れるよう、いったん自分で入れて測り、戻す
      // (戻さないと、React が知っている値と DOM がずれる)
      const before = frame.style[prop];
      frame.style[prop] = `${drag.size}px`;
      actual = Math.round(extentOf(frame));
      frame.style[prop] = before;
    }
    setDragSize(null);
    // 動いていなければ保存しない (保存値を、いまのタイルに合わせた値で上書きしない)
    if (actual !== drag.from) onResize(actual);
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
        ref={frameRef}
        className={`side-pane-frame side-pane-frame-${side}`}
        style={{ [prop]: `${shown}px`, display: open ? undefined : 'none' }}
      >
        {children}
      </div>
    </>
  );
}
