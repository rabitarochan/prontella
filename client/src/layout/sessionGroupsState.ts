// セッショングループツリー (ターミナル / エージェントのタブグループ) の localStorage
// 永続化。editorState.ts の loadDoc / saveDoc / loadLeafEditorState /
// saveLeafEditorState / pruneEditorState と同型 (worktree ごとに 1 ドキュメント)。
//
// ドキュメント内の区画は「スロット」で引く。1 つのタイル (leaf) はターミナル・
// エージェント・CLI の各ビューを同時に持ち、それぞれが独立したグループツリーを
// 持つため、スロットは `leafId` (ターミナル。従来の保存データと同じキー) または
// `leafId:view` (それ以外のビュー) になる。leaf id は 16 進の英数字だけなので ':' は衝突しない。
//
// ストレージキーの接頭辞だけは editorState.ts 側に置いてある — 依存方向を
// 一方向に保つため (editorState.ts の TILE_LAYOUT_STORAGE_PREFIX と同じ理由)。
// 接頭辞の名前 (TERM_STATE) と値はターミナル専用だった頃のまま。変えると既存の
// 保存データが読めなくなるので改名しない。

import { TERM_STATE_STORAGE_PREFIX } from '../editorState';
import { allSessionGroups, sanitizeSessionGroups } from './sessionGroups';
import type { TabGroupsStateOf } from './tabGroups';

/** 1 パネルぶんのグループツリー + アクティブグループ。 */
export type SessionGroupsState = TabGroupsStateOf<string>;

interface WorktreeSessionGroupsState {
  version: 1;
  leaves: Record<string, SessionGroupsState>;
}

function emptyDoc(): WorktreeSessionGroupsState {
  return { version: 1, leaves: {} };
}

/** スロットキー。view を省くとターミナル (= leafId そのまま。従来互換)。 */
export function sessionGroupsSlot(leafId: string, view?: string): string {
  return view ? `${leafId}:${view}` : leafId;
}

/** スロットキー → それを持つ leaf の id。 */
export function slotLeafId(slot: string): string {
  const i = slot.indexOf(':');
  return i === -1 ? slot : slot.slice(0, i);
}

/** localStorage から読んだ値の防御的検証。スロット単位で捨てる。 */
export function sanitizeSessionGroupsState(value: unknown): WorktreeSessionGroupsState | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { version?: unknown; leaves?: unknown };
  if (v.version !== 1) return null;
  if (typeof v.leaves !== 'object' || v.leaves === null) return null;

  const leaves: Record<string, SessionGroupsState> = {};
  for (const [slot, raw] of Object.entries(v.leaves as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const slice = raw as { groups?: unknown; activeGroupId?: unknown };
    const groups = sanitizeSessionGroups(slice.groups);
    if (!groups) continue;
    const all = allSessionGroups(groups);
    const activeGroupId =
      typeof slice.activeGroupId === 'string' && all.some((g) => g.id === slice.activeGroupId)
        ? slice.activeGroupId
        : all[0].id;
    leaves[slot] = { groups, activeGroupId };
  }
  return { version: 1, leaves };
}

function loadDoc(worktreePath: string): WorktreeSessionGroupsState {
  try {
    const raw = localStorage.getItem(TERM_STATE_STORAGE_PREFIX + worktreePath);
    if (raw) {
      const parsed = sanitizeSessionGroupsState(JSON.parse(raw));
      if (parsed) return parsed;
    }
  } catch {
    // broken JSON / storage unavailable — fall through to an empty document
  }
  return emptyDoc();
}

function saveDoc(worktreePath: string, doc: WorktreeSessionGroupsState): void {
  try {
    localStorage.setItem(TERM_STATE_STORAGE_PREFIX + worktreePath, JSON.stringify(doc));
  } catch {
    // storage full / unavailable — state just won't persist
  }
}

export function loadSessionGroupsState(worktreePath: string, slot: string): SessionGroupsState | null {
  return loadDoc(worktreePath).leaves[slot] ?? null;
}

export function saveSessionGroupsState(
  worktreePath: string,
  slot: string,
  state: SessionGroupsState,
): void {
  const doc = loadDoc(worktreePath);
  saveDoc(worktreePath, { ...doc, leaves: { ...doc.leaves, [slot]: state } });
}

/** `liveLeafIds` に居ない leaf のスロットを落とした leaves。変化が無ければ同じ参照を返す。 */
export function prunedSlots<S>(leaves: Record<string, S>, liveLeafIds: string[]): Record<string, S> {
  const live = new Set(liveLeafIds);
  const entries = Object.entries(leaves);
  if (entries.every(([slot]) => live.has(slotLeafId(slot)))) return leaves;
  return Object.fromEntries(entries.filter(([slot]) => live.has(slotLeafId(slot))));
}

/** Drop slots whose leaf no longer exists. */
export function pruneSessionGroupsState(worktreePath: string, liveLeafIds: string[]): void {
  const doc = loadDoc(worktreePath);
  const leaves = prunedSlots(doc.leaves, liveLeafIds);
  if (leaves !== doc.leaves) saveDoc(worktreePath, { ...doc, leaves });
}
