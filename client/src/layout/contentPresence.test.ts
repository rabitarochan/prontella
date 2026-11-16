import { describe, expect, it } from 'vitest';
import { EMPTY_PRESENCE, reconcilePresence, type Presence } from './contentPresence';

const GRACE = 400;
const keys = (p: Presence) => [...p.mounted].sort();

describe('reconcilePresence', () => {
  it('present になったキーを描く', () => {
    const step = reconcilePresence(EMPTY_PRESENCE, ['term:a', 'chat:b'], 0, GRACE);
    expect(keys(step.next)).toEqual(['chat:b', 'term:a']);
    expect(step.dropped).toEqual([]);
    expect(step.waitMs).toBeNull();
  });

  it('present から外れても、猶予のあいだは描き続ける', () => {
    const a = reconcilePresence(EMPTY_PRESENCE, ['term:a'], 0, GRACE).next;
    const step = reconcilePresence(a, [], 100, GRACE);
    expect(keys(step.next)).toEqual(['term:a']);
    expect(step.dropped).toEqual([]);
    expect(step.waitMs).toBe(GRACE);
  });

  it('猶予の起点は最初に不在になった時刻で、判定し直すたびに延びない', () => {
    const a = reconcilePresence(EMPTY_PRESENCE, ['term:a'], 0, GRACE).next;
    const b = reconcilePresence(a, [], 100, GRACE).next;
    const mid = reconcilePresence(b, [], 300, GRACE);
    expect(mid.waitMs).toBe(200);
    const end = reconcilePresence(mid.next, [], 500, GRACE);
    expect(end.dropped).toEqual(['term:a']);
    expect(keys(end.next)).toEqual([]);
    expect(end.waitMs).toBeNull();
  });

  it('別のパネルへの移動: 猶予のうちに戻れば捨てず、猶予も仕切り直す', () => {
    const a = reconcilePresence(EMPTY_PRESENCE, ['term:a'], 0, GRACE).next;
    const gone = reconcilePresence(a, [], 10, GRACE).next;
    const back = reconcilePresence(gone, ['term:a'], 20, GRACE);
    expect(back.dropped).toEqual([]);
    expect(back.waitMs).toBeNull();
    expect(back.next.absentSince.size).toBe(0);
    // もう一度不在になったら、起点は新しい時刻
    const again = reconcilePresence(back.next, [], 1000, GRACE);
    expect(again.dropped).toEqual([]);
    expect(again.waitMs).toBe(GRACE);
  });

  it('捨てるのは猶予が切れたキーだけ。ほかのキーには触れない', () => {
    let p = reconcilePresence(EMPTY_PRESENCE, ['term:a', 'term:b', 'chat:c'], 0, GRACE).next;
    p = reconcilePresence(p, ['term:b', 'chat:c'], 100, GRACE).next; // a が不在に
    p = reconcilePresence(p, ['term:b'], 300, GRACE).next; // c が不在に
    const step = reconcilePresence(p, ['term:b'], 520, GRACE);
    expect(step.dropped).toEqual(['term:a']);
    expect(keys(step.next)).toEqual(['chat:c', 'term:b']);
    expect(step.waitMs).toBe(180);
  });

  it('一度も present になっていないキーは描かない', () => {
    const step = reconcilePresence(EMPTY_PRESENCE, [], 0, GRACE);
    expect(keys(step.next)).toEqual([]);
  });
});
