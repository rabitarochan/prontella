// タブの中身 (ターミナル / チャット) を「いま描くかどうか」の判定。React を含まない
// 純関数 (描く側は components/tabs/SessionContents.tsx)。
//
// 中身は worktree に 1 つの層が描き、各パネルは「自分のタブ列にあるキー」を層へ
// 届ける (present)。キーがどのパネルにも無くなったら中身を捨てるが、**すぐには捨てない**:
// タブを別のパネルへ動かすと「元のパネルから消える」と「先のパネルに現れる」が
// 別々の描画に割れることがあり、その隙間で捨てると中身が作り直される
// (ターミナルは接続とスクロールバック、チャットは下書きとスクロール位置を失う)。
// 不在が `graceMs` 続いて初めて捨てる。

export interface Presence {
  /** いま描いているキー。 */
  mounted: ReadonlySet<string>;
  /** どのパネルにも無くなった時刻 (猶予の起点)。present に戻れば消える。 */
  absentSince: ReadonlyMap<string, number>;
}

export const EMPTY_PRESENCE: Presence = { mounted: new Set(), absentSince: new Map() };

export interface PresenceStep {
  next: Presence;
  /** 今回捨てたキー (host を外す対象)。 */
  dropped: string[];
  /** 猶予中のキーが残っているとき、次に判定し直すまでの時間。無ければ null。 */
  waitMs: number | null;
}

/**
 * `present` (いまどこかのパネルのタブ列にあるキー) を取り込んで 1 歩進める。
 * - present のキーは描く (一度も present になっていないキーは描かない)
 * - present から外れたキーは猶予に入り、`graceMs` 経っても戻らなければ捨てる
 */
export function reconcilePresence(
  prev: Presence,
  present: Iterable<string>,
  now: number,
  graceMs: number,
): PresenceStep {
  const here = new Set(present);
  const mounted = new Set<string>(here);
  const absentSince = new Map<string, number>();
  const dropped: string[] = [];
  let waitMs: number | null = null;

  for (const key of prev.mounted) {
    if (here.has(key)) continue;
    const since = prev.absentSince.get(key) ?? now;
    const left = graceMs - (now - since);
    if (left <= 0) {
      dropped.push(key);
      continue;
    }
    mounted.add(key);
    absentSince.set(key, since);
    waitMs = waitMs === null ? left : Math.min(waitMs, left);
  }
  return { next: { mounted, absentSince }, dropped, waitMs };
}
