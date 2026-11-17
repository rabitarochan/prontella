import { useRef, type CSSProperties, type ReactNode } from 'react';
import { Panel } from 'react-resizable-panels';

/**
 * A react-resizable-panels Panel whose `defaultSize` is frozen at mount.
 *
 * Why: `defaultSize` is one of the deps of Panel's registration effect, so
 * feeding the live tree sizes back into it makes the panel unregister and
 * re-register on every drag. react-resizable-panels keeps `group.panels` in
 * visual order by re-sorting on each registration using `offsetLeft` /
 * `offsetTop`, while the separator → panel pairing is rebuilt from live DOM
 * order at pointerdown. A drag resolves the pair through
 * `group.panels.indexOf(...)`, so the two orders must agree.
 *
 * Inside a `display: none` subtree (TileWorkspace hides the non-active views)
 * every offset reads 0, the sort ties, and the array keeps *insertion* order.
 * A re-registration of only some panels there permanently reverses the pair
 * until the Group remounts — the drag then resizes the wrong panels, or moves
 * the boundary opposite to the pointer. Measured (2026-08-29, Chrome, v4.12.2):
 * hidden + partial re-registration turned a +60px drag into left −58 / right
 * +58; with the size frozen the same sequence stays +60 / −60.
 *
 * Freezing is safe because both split trees key their Group by structure, so a
 * change in the child set remounts this component and re-reads the tree sizes.
 * While the Group lives, the library's own layout state is the source of truth
 * for the rendered sizes.
 */
/**
 * ライブラリーへ渡す Panel id。アプリ側の id (`newId()` の 8 桁 hex 等) に接頭辞を
 * 付けて **数値文字列になり得ない** 形にする。react-resizable-panels は layout を
 * `{ [panelId]: pct }` で持ち、ドラッグ計算で `Object.values(layout)` を panels 配列の
 * 添字と突き合わせる。JS のオブジェクトは `"57412659"` のような正準整数キーを
 * 挿入順に関係なく先頭へ並べるため、そういう id が 1 枚でも混じると値と添字が
 * ずれ、ハンドルがポインターと逆方向に動く (2026-10-20 実機で確認)。
 * `onLayoutChanged` の layout を引くときも必ずこれを通すこと。
 */
export const panelId = (id: string): string => `p-${id}`;

export default function SplitPanel({
  id,
  initialSize,
  fixedPx,
  minSize = '120px',
  className,
  style,
  children,
}: {
  id: string;
  /** ドラッグで縮められる下限 (既定 120px)。中身が大きい区画 (worktree 画面) は広めに取る。 */
  minSize?: string;
  /** 省略すると Panel は defaultSize 無しになり、**残りを兄弟と等分**で受け取る
   *  (react-resizable-panels の既定レイアウト計算)。畳まれた兄弟がいる Group で
   *  展開中のペインに使う — px と % を兄弟で混ぜずに合計 100% を保てる。 */
  initialSize?: string;
  /** 畳まれたペイン: この px にサイズを固定し、ドラッグで開けなくする。 */
  fixedPx?: number;
  className: string;
  /** `overflow: hidden` の後にマージされる追加スタイル。Panel は className と style を
   *  **内側の div** に付け、その既定は `overflow: auto`。インラインはクラス規則に勝つので、
   *  ペイン自身がスクロールする必要がある場合 (`.git-side`) はここで上書きする。 */
  style?: CSSProperties;
  children: ReactNode;
}) {
  const frozen = useRef({ initialSize, fixedPx }).current;
  const fixed = frozen.fixedPx !== undefined ? `${frozen.fixedPx}px` : null;
  return (
    <Panel
      id={panelId(id)}
      defaultSize={fixed ?? frozen.initialSize}
      minSize={fixed ?? minSize}
      maxSize={fixed ?? undefined}
      className={className}
      style={{ overflow: 'hidden', ...style }}
    >
      {children}
    </Panel>
  );
}
