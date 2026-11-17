// 1 セッショングループ = タブ列 + 本文 (コンテンツ host の受け皿) + フッター。
// ターミナル / エージェント / ペインのどのパネルでも同じもの — 中身が xterm なのか
// チャットなのかファイルなのかは知らない。
//
// 本文は「自分のグループが持つ全タブの host div を appendChild する」だけ。
// host はキーごとに 1 つだけある安定 DOM ノード (持ち主は SessionTabsPanel か、
// worktree の SessionContents 層) で、その中身は createPortal されたコンテンツ。
// グループ間の移動もタイルの分割も appendChild による DOM の移動になるので、
// コンテンツは remount されない (= WebSocket もスクロールバックも入力中の下書きも無傷)。
// TileGrid.tsx / TilePane.adoptHost と同じパターン (pj-client-ui-state §14)。

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { DropZone } from '../../layout/dropZones';
import type { SessionGroup } from '../../layout/sessionGroups';
import type { TabDrag, TabScope } from '../../layout/tabDnd';
import TabDropOverlay from './TabDropOverlay';
import TabStrip, { type TabStripItem } from './TabStrip';

export interface SessionGroupCallbacks {
  onActivate: (sessionId: string) => void;
  onCloseTab: (sessionId: string) => void;
  /** ストリップへのドロップ。index はドラッグ元タブ込みの並びに対する挿入位置。 */
  onDropTab: (index: number, drag: TabDrag) => void;
  /** 本文 5 ゾーンへのドロップ (中央 = 移動、上下左右 = その方向へ分割作成)。 */
  onDropZone: (zone: DropZone, drag: TabDrag) => void;
  onFocusGroup: () => void;
}

export default function SessionGroupPane({
  scope,
  root,
  group,
  leafId,
  items,
  isActiveGroup,
  hostFor,
  accepts,
  emptyContent,
  actions,
  footer,
  callbacks,
}: {
  /** タブ列の既定の種類。種類が混ざるパネル (ペイン) は渡さず、items のタブごとに決める。 */
  scope?: TabScope;
  /** worktree パス (ドラッグに載せる)。 */
  root: string;
  group: SessionGroup;
  leafId: string;
  /** group.tabs と同じ並びのタブ表示。 */
  items: TabStripItem[];
  isActiveGroup: boolean;
  /** タブのキー → 安定 host div。 */
  hostFor: (key: string) => HTMLDivElement;
  /** このグループが受けるドラッグか (自分のタブの移動か、よそからの引き取りかはパネルが決める)。 */
  accepts: (drag: TabDrag) => boolean;
  /** タブが 1 枚も無いグループの本文 (接続中 / 新規作成の案内)。 */
  emptyContent: ReactNode;
  /** タブ列の右端のボタン群。 */
  actions: ReactNode;
  /** 本文の下に出す帯 (ターミナルのアクティビティバー等)。 */
  footer?: ReactNode;
  callbacks: SessionGroupCallbacks;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);

  // このグループが持つ host を本文へ取り込み、アクティブなタブの host だけを見せる。
  //
  // appendChild は同じ親の下でも一度切り離して挿し直すため、フォーカスと選択が
  // 黙って落ちる — 親が既に自分なら触らない冪等ガードが必須 (TilePane.adoptHost と
  // 同じ理由)。
  //
  // host は全面に重なる (position:absolute; inset:0) ので、非アクティブな host を
  // 残すと **中身が display:none でも箱だけが上に被さり**、下のアクティブなタブへの
  // クリックを吸う。host ごと hidden にして当たり判定からも外す。
  //
  // layout effect にしているのは、描画より前に済ませるため。passive effect だと、
  // クリック以外の契機 (タブを閉じて隣がアクティブになる等) でアクティブが替わったとき、
  // 「前のタブは消えたが次の host はまだ hidden」の 1 フレームが空白で描かれうる。
  //
  // 依存配列を付けず**毎回走らせる**: 同じキーでも hostFor が返す host は替わりうる
  // (ペインのタブは、セッションの種類が分かった時点で host の持ち主がパネルから
  // worktree の層へ替わる)。タブ列が変わったときだけ走らせると、替わった host を
  // 取り込み直す契機が無く、タブはあるのに本文が空のまま残る
  // (pj-client-ui-state §14 と同じ型)。冪等ガードがあるので、毎回走っても
  // DOM に触るのは実際に変わったときだけ。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    for (const id of group.tabs) {
      const host = hostFor(id);
      if (host.parentElement !== body) body.appendChild(host);
      const hidden = id !== group.activeKey;
      if (host.hidden !== hidden) host.hidden = hidden;
    }
    // 他グループ / 他パネルへ移った host は、移動先の同じ effect が appendChild で
    // 引き取る (appendChild は元の親から自動で外す) ので後始末は不要。
    //
    // ただし、もうこのグループのタブではないのに本文に残っている host は隠す。
    // 閉じたタブの host は持ち主が少し遅れて捨てる (worktree の層は、別パネルへの
    // 移動と区別が付くまで猶予を置く) ので、そのあいだ次のタブの上に重なって見える。
    // 移動先が先にこの effect を走らせていれば host は既にここに無く、後なら移動先が
    // 取り込むときに表示へ戻す — どちらの順でも正しくなる。
    const mine = new Set(group.tabs);
    for (const el of Array.from(body.children)) {
      if (!(el instanceof HTMLElement) || !el.classList.contains('term-host')) continue;
      const id = el.dataset.sessionId;
      if (id !== undefined && !mine.has(id) && !el.hidden) el.hidden = true;
    }
  });

  return (
    <section
      className={`term-group ${isActiveGroup ? 'active' : ''}`}
      onMouseDownCapture={callbacks.onFocusGroup}
    >
      <TabStrip
        scope={scope}
        root={root}
        leafId={leafId}
        groupId={group.id}
        items={items}
        activeKey={group.activeKey}
        accepts={accepts}
        onActivate={callbacks.onActivate}
        onClose={callbacks.onCloseTab}
        onDropTab={callbacks.onDropTab}
      >
        {actions}
      </TabStrip>
      <div className="term-group-body" ref={bodyRef}>
        {group.tabs.length === 0 && <div className="term-empty">{emptyContent}</div>}
        <TabDropOverlay accepts={accepts} onDropZone={callbacks.onDropZone} />
      </div>
      {footer}
    </section>
  );
}
