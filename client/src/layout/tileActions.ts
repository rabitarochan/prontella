// タイルの操作の窓口。ワークスペース 1 つぶん (useWorkspaceTiles が作る) を、タイルの
// グリッドとその中身 (TileGrid / TilePane / TileWorkspace / SidePane) へ渡す。

import type { ResumeAs } from './allSessions';
import type { DropZone } from './dropZones';
import type { PaneSide, SessionOwner, TileLayout, TileOwner, TileView } from './tileTree';

/** タイル DnD のドロップ先ゾーン。上下左右 = その方向へ分割挿入、center = 位置交換。 */
export type TileDropZone = DropZone;

export interface TileActions {
  /** このワークスペースのタイルの木。 */
  layout: TileLayout;
  focusedLeafId: string | null;
  focusLeaf: (leafId: string) => void;
  /**
   * Split a leaf; the new tile starts as an empty terminal view **of the same
   * worktree** (a second tile for that worktree).
   */
  split: (leafId: string, dir: 'row' | 'column') => void;
  /** Close a tile. Kills its live terminal sessions (with confirm). */
  close: (leafId: string) => Promise<void>;
  /** Switch which view (files / git / term) a tile shows. */
  setView: (leafId: string, view: TileView) => void;
  /** Activate a terminal tab within a tile. */
  setActiveSession: (leafId: string, sessionId: string) => void;
  /** Close a terminal tab: kills the session if alive, then removes the tab. */
  closeSessionTab: (leafId: string, sessionId: string) => Promise<void>;
  /**
   * Create a terminal session as a new tab, in the worktree of the target
   * tile. Target: explicit leaf, else the focused leaf. Switches the tile to
   * the terminal view and activates the new tab. タイルが 1 枚も無ければ何もしない
   * (どの worktree で開くかが決まらない)。
   */
  openTerminal: (run?: string, leafId?: string, view?: 'term' | 'cli') => Promise<void>;
  /**
   * Create a chat (Agent SDK) session as a new tab. Target は openTerminal と同じ。
   * Switches the tile to the chat view and activates the new tab. resume に保存済み
   * セッションの deckId を渡すと再開になる。
   */
  openChat: (leafId?: string, resume?: string) => Promise<void>;
  /**
   * DnD でのレイアウト再構成: src タイルを target の上下左右へ分割挿入、
   * または center で位置交換。中身は leaf.id 追従の Portal なので remount しない。
   */
  move: (srcId: string, targetId: string, zone: TileDropZone) => void;
  /**
   * 左の一覧からドラッグした worktree を、タイル `targetLeafId` の `zone` へ落とす
   * (その worktree の新しいタイルが 1 枚できる)。target が null = 空のワークスペースへ。
   */
  dropWorktree: (owner: TileOwner, targetLeafId: string | null, zone: TileDropZone) => void;
  /** Persist pane sizes after a drag. */
  applySizes: (splitId: string, sizes: number[]) => void;
  /** Fold/unfold one tile down to its header (no-op when it is the last open one). */
  minimize: (leafId: string) => void;
  /** Fold every other tile / restore them all. */
  toggleMaximize: (leafId: string) => void;
  /** Give every split an equal share and unfold everything. */
  equalize: () => void;

  // ---- タイルの右ペイン / 下ペイン (状態は leaf.panes) ----

  /** ペインを開く / 閉じる。閉じても中身は生かしたまま隠すだけ (セッションは殺さない)。 */
  setPaneOpen: (leafId: string, side: PaneSide, open: boolean) => void;
  togglePane: (leafId: string, side: PaneSide) => void;
  /** ペインの幅 (right) / 高さ (bottom) を px で保存する。 */
  resizePane: (leafId: string, side: PaneSide, size: number) => void;
  /**
   * セッションタブの持ち主を移す (タブのドラッグ)。タイルの本体 ⇔ ペイン、タイル ⇔ タイル、
   * ペイン ⇔ ペインのどれも同じ操作。`cli` はペインへ移すときの見せ方 (CLI チャット画面)。
   * 別の worktree のタイルへは移せない (受け側がドラッグの worktree を照合して断る)。
   */
  moveSession: (sessionId: string, target: SessionOwner, opts?: { cli?: boolean }) => void;
  /** ペインのセッションタブを閉じる: 生きていれば殺してから所有から外す。 */
  closePaneSession: (leafId: string, side: PaneSide, sessionId: string) => Promise<void>;
  /** ペインに新しいターミナルを作る (ペインが閉じていれば開く)。 */
  openTerminalInPane: (leafId: string, side: PaneSide, run?: string) => Promise<void>;
  /** ペインに新しいエージェント (SDK チャット) を作る。resume で保存済みセッションを再開。 */
  openChatInPane: (leafId: string, side: PaneSide, resume?: string) => Promise<void>;
  /**
   * ペインに、以前の会話 (Claude Code の会話 ID) の続きを開く。as で形を選ぶ:
   * 'cli' = ターミナルの Claude Code / 'agent' = エージェント。その会話を別のタブが
   * 開いていると失敗する (呼び出し側が知らせる)。
   */
  resumeInPane: (leafId: string, side: PaneSide, as: ResumeAs, sessionId: string) => Promise<void>;
}
