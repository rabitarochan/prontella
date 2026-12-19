// テストから画面を操作するための小さな部品。要素は、文言ではなくクラスと並び順で選ぶ
// (文言で選ぶのは、検索語を打つパレットだけ)。

import fs from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { APP, PID_FILE, RESTART_FILE, repoDir, type Repo } from './env';

/** 表示中のワークスペースにある、その worktree のタイル。 */
export function tileOf(page: Page, repo: Repo): Locator {
  return page
    .locator('.ws-page:not([hidden]) .tile-pane')
    .filter({ has: page.locator(`.tile-owner[title$="${repo}"]`) });
}

/** 左の一覧からその worktree を開く (タイルが無ければ並び、あればそこへ移る)。 */
export async function openWorktree(page: Page, repo: Repo): Promise<Locator> {
  // 行の title は「worktree のパス + 改行 + 操作の案内」。パスを含む行を選ぶ
  await page.locator('.wt-row').and(page.getByTitle(repoDir(repo))).click();
  const tile = tileOf(page, repo);
  await expect(tile).toBeVisible();
  return tile;
}

// タイルの左のアイコン列の並び (TilePane.tsx の VIEWS)
const VIEWS = { files: 0, git: 1, term: 2 } as const;

/** タイルのパネルを切り替える。 */
export async function showView(tile: Locator, view: keyof typeof VIEWS): Promise<void> {
  const button = tile.locator('.tile-activity-btn').nth(VIEWS[view]);
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** ファイルのパネルでファイルを開き、エディターの本文 (クリックして打てる場所) を返す。 */
export async function openFile(tile: Locator, name: string): Promise<Locator> {
  await showView(tile, 'files');
  await tile.locator('.tree-row').filter({ hasText: name }).click();
  const lines = tile.locator('.monaco-editor .view-lines').first();
  await expect(lines).toBeVisible();
  await expect(tile.locator('.editor-reload-overlay:visible')).toHaveCount(0);
  return lines;
}

/** エディターが打鍵を受ける要素 (Monaco の EditContext 版)。フォーカスの行き先を確かめるのに使う。 */
export function editorInput(tile: Locator): Locator {
  return tile.locator('.monaco-editor .native-edit-context').first();
}

/** 見えているエディターの本文。行は画面の位置で並べる (DOM の順は行の順ではない)。 */
export async function editorText(tile: Locator): Promise<string> {
  return tile
    .locator('.monaco-editor')
    .first()
    .evaluate((el) =>
      Array.from(el.querySelectorAll('.view-lines .view-line'))
        .map((line) => ({ top: line.getBoundingClientRect().top, text: (line.textContent ?? '').replace(/ /g, ' ') }))
        .sort((a, b) => a.top - b.top)
        .map((line) => line.text)
        .join('\n'),
    );
}

// タイルのヘッダーのペイン開閉ボタンの並び (TilePane.tsx の PANE_TOGGLES)
const PANES = { bottom: 0, right: 1 } as const;
export type Side = keyof typeof PANES;

/** タイルのペインを開いて、その中身を返す。 */
export async function openPane(tile: Locator, side: Side): Promise<Locator> {
  const toggle = tile.locator('.pane-toggle').nth(PANES[side]);
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  const pane = tile.locator(`.side-pane-${side}`);
  await expect(pane).toBeVisible();
  return pane;
}

/** タイルの本体の、ターミナルのパネル。 */
export function termPanel(tile: Locator): Locator {
  return tile.locator('.session-panel-term');
}

/** 空のパネル (タイルの本体 / ペイン) の案内ボタンから、シェルを作る。最初のボタンがシェル。 */
export async function newShell(panel: Locator): Promise<void> {
  await panel.locator('.term-empty-buttons button').first().click();
}

/** いまキーボードのある場所へ 1 行打って、Enter を押す。 */
export async function typeLine(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

/**
 * シェルが worktree の直下に書いたファイルの中身 (無ければ null)。
 *
 * 「打った文字がどのシェルに入ったか」は、画面ではなくシェル自身に言わせる: 画面に出た
 * 文字は、シェルが受け取る前のエコーでも現れる。ファイル名は o-*.txt (Git からは除外済み)。
 * Windows PowerShell の `>` は UTF-16 で書くので、BOM を見て読み分ける。
 */
export function shellFile(repo: Repo, name: string): string | null {
  const file = path.join(repoDir(repo), name);
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/^﻿/, '').trim();
}

/**
 * 作ったばかりのシェルが、打鍵を処理できるようになるまで待つ。クリックしてキーボードを
 * 渡し、目印のファイルを書かせる。`setup` は目印の前に実行させる 1 行 (変数の設定など)。
 */
export async function shellReady(page: Page, repo: Repo, terminal: Locator, setup = ''): Promise<void> {
  await terminal.click();
  const mark = `o-ready-${Date.now()}.txt`;
  await typeLine(page, `${setup}${setup ? '; ' : ''}"ok">${mark}`);
  await expect.poll(() => shellFile(repo, mark), { timeout: 30_000 }).toBe('ok');
}

/** その worktree で動いているセッション (サーバーに聞く)。 */
export async function sessionsOf(repo: Repo): Promise<Array<{ id: string; kind: 'pty' | 'sdk'; title: string }>> {
  const res = await fetch(`${APP}/api/terminals?cwd=${encodeURIComponent(repoDir(repo))}`);
  return (await res.json()) as Array<{ id: string; kind: 'pty' | 'sdk'; title: string }>;
}

/**
 * サーバーが持っている、そのターミナルの画面の文字。制御シーケンスと空白・改行をすべて除く —
 * 長いコマンドは幅で折り返すので、「この並びが打ち込まれたか」は詰めた文字列で探す。
 * 画面 (xterm) は WebGL で描くので、DOM からは読めない。
 */
export async function terminalText(sessionId: string): Promise<string> {
  const ws = new WebSocket(`${APP.replace(/^http/, 'ws')}/ws/term?id=${sessionId}`);
  try {
    const data = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('terminal snapshot timed out')), 5_000);
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return; // 以後の出力 (バイナリ) は要らない
        const msg = JSON.parse(event.data) as { type?: string; data?: string };
        if (msg.type !== 'snapshot') return;
        clearTimeout(timer);
        resolve(msg.data ?? '');
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('terminal socket failed'));
      });
    });
    // eslint-disable-next-line no-control-regex
    return data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '').replace(/\s+/g, '');
  } finally {
    ws.close();
  }
}

/** サーバーを強制終了し (更新やクラッシュと同じく、後始末の機会は無い)、起動し直すまで待つ。 */
export async function restartServer(): Promise<void> {
  const before = fs.readFileSync(PID_FILE, 'utf8');
  fs.writeFileSync(RESTART_FILE, '');
  process.kill(Number(before), 'SIGKILL');
  await expect.poll(() => fs.readFileSync(PID_FILE, 'utf8')).not.toBe(before);
  await expect.poll(() => fetch(`${APP}/api/settings`).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true);
  // 起動直後のリポジトリー一覧は git を起動して作るので、この環境では 2〜30 秒かかる (2026-12-19 実測)。
  // 画面がそれを待って「読み込み中」のまま時間切れにならないよう、先に作らせておく
  expect((await fetch(`${APP}/api/repos`, { signal: AbortSignal.timeout(90_000) })).ok).toBe(true);
}

/** ヘッダー左のワークスペースのタブ。 */
export function workspaceTabs(page: Page): Locator {
  return page.locator('.ws-tab');
}

/** 「+」で空のワークスペースを足す (足したワークスペースが表示中になる)。 */
export async function addWorkspace(page: Page): Promise<void> {
  const count = await workspaceTabs(page).count();
  await page.locator('.ws-tab-add').click();
  await expect(workspaceTabs(page)).toHaveCount(count + 1);
}

/** n 番目のワークスペースへ切り替える。 */
export async function switchWorkspace(page: Page, index: number): Promise<void> {
  const tab = workspaceTabs(page).nth(index);
  await tab.locator('.ws-tab-name').click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}
