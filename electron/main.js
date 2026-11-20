// Electron デスクトップ版の main プロセス (スパイク。docs/adr/0001-electron-desktop-distribution.md)。
// サーバーは npm 版と同じ bin/mori.js を utilityProcess で起動し、窓はそれを表示するだけ。
// 窓を閉じてもトレイに残り、ターミナルセッションは生き続ける。終了はトレイメニューから。
import { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, shell, utilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const assets = path.join(here, 'assets');
// 既定は npm 版と同じ 3711。開発中は本物の deck と衝突しないよう MORI_DESKTOP_PORT で逃がす
const port = process.env.MORI_DESKTOP_PORT ?? '3711';
const origin = `http://127.0.0.1:${port}`;
// タイトルバー統合: OS のタイトルバーを消し、ウィンドウボタンだけをページ右上に重ねる。
// 背景は透明にしてページ側のヘッダーの色を透かす。高さはワークスペースのタブ行 (.ws-header) に合わせる。
// macOS は信号ボタンが左上の Rail に重なるので、対応するまで OS のタイトルバーのまま
const titleBarOverlay =
  process.platform === 'darwin' ? undefined : { color: '#00000000', symbolColor: '#888888', height: 36 };

app.setName('Mori');
// Windows の通知・タスクバーのグループ化に使う ID (インストーラー化するときに appId と揃える)
app.setAppUserModelId('dev.mori.desktop');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(main);
}

/** @type {Electron.UtilityProcess | null} */
let server = null;
/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
let quitting = false;
let hintShown = false;

function startServer() {
  // 隔離検証用: サーバーにだけ別の USERPROFILE を渡す (= ~/.mori を差し替える)。
  // Electron 本体の USERPROFILE を差し替えると Chromium が STATUS_BREAKPOINT で落ちるため
  // (実測)、pj-isolated-verify の「USERPROFILE を差し替えて起動」はこの形でしか使えない
  const { MORI_DESKTOP_SERVER_USERPROFILE: serverHome, ...env } = process.env;
  if (serverHome) env.USERPROFILE = serverHome;
  server = utilityProcess.fork(path.join(root, 'bin/mori.js'), ['--port', port, '--no-open'], {
    env,
    stdio: 'pipe',
    serviceName: 'Mori Server',
  });
  server.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`));
  server.on('exit', (code) => {
    server = null;
    if (quitting) return;
    dialog.showErrorBox('Mori', `サーバーが終了しました (exit ${code})。アプリを終了します。`);
    quit();
  });
}

async function waitReady(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/repos`);
      if (res.ok) return true;
    } catch {
      // まだ上がっていない
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** 動いているセッション数。数えられなければ null (確認を出す側で「不明」として扱う) */
async function liveSessionCount() {
  try {
    const res = await fetch(`${origin}/api/terminals`, { signal: AbortSignal.timeout(2000) });
    const list = await res.json();
    return Array.isArray(list) ? list.length : null;
  } catch {
    return null;
  }
}

/** トレイの「終了」。セッションが動いていれば、止まることを確認してから終了する */
async function confirmAndQuit() {
  const n = await liveSessionCount();
  if (n !== 0) {
    const detail =
      n === null
        ? '動いているセッションを確認できませんでした。終了すると、ターミナルとエージェントはすべて止まります。'
        : `${n} 個のセッション (ターミナル / エージェント) が動いています。終了すると、すべて止まります。`;
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Mori',
      message: 'Mori を終了しますか?',
      detail,
      buttons: ['終了', 'キャンセル'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) return;
  }
  quit();
}

function quit() {
  quitting = true;
  app.quit();
}

function createTray() {
  tray = new Tray(path.join(assets, 'tray.png'));
  tray.setToolTip('Mori');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Mori を開く', click: () => showWindow() },
      { type: 'separator' },
      { label: '終了', click: () => void confirmAndQuit() },
    ]),
  );
  tray.on('click', () => showWindow());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    autoHideMenuBar: true,
    title: 'Mori',
    icon: path.join(assets, 'icon.png'),
    ...(titleBarOverlay && { titleBarStyle: 'hidden', titleBarOverlay }),
    webPreferences: { preload: path.join(here, 'preload.cjs') },
  });
  win.once('ready-to-show', () => win?.show());
  // 同一 origin は窓内で、外部リンクは既定ブラウザーで開く
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(origin)) return { action: 'allow' };
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(origin)) return;
    e.preventDefault();
    void shell.openExternal(url);
  });
  win.webContents.on('did-finish-load', () => console.log(`[desktop] loaded ${win?.webContents.getURL()}`));
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') console.error(`[renderer] ${e.message}`);
  });
  // バツで閉じても終了しない: 隠してトレイに残す。セッションはサーバーの中で生き続ける
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win?.hide();
    if (!hintShown && Notification.isSupported()) {
      hintShown = true;
      new Notification({
        title: 'Mori はトレイで動いています',
        body: 'ターミナルとエージェントはそのまま動き続けます。終了するにはトレイアイコンを右クリックしてください。',
        icon: path.join(assets, 'icon.png'),
      }).show();
    }
  });
  win.on('closed', () => (win = null));
}

async function main() {
  startServer();
  if (!(await waitReady())) {
    dialog.showErrorBox('Mori', `サーバーの起動を確認できませんでした: ${origin}`);
    quit();
    return;
  }
  createTray();
  createWindow();
  await win?.loadURL(origin);
}

// preload.cjs から: テーマが変わったらウィンドウボタンの記号色を合わせる
ipcMain.on('mori:titlebar-colors', (e, colors) => {
  if (!titleBarOverlay || !win || e.sender !== win.webContents) return;
  const symbolColor = typeof colors?.symbolColor === 'string' ? colors.symbolColor : null;
  if (symbolColor && /^#[0-9a-f]{6}$/i.test(symbolColor)) win.setTitleBarOverlay({ ...titleBarOverlay, symbolColor });
});

// トレイ以外の経路 (OS のシャットダウン・ログオフ等) での終了も含め、サーバーを確実に止める
app.on('before-quit', () => {
  quitting = true;
  server?.kill();
});

// 窓は閉じずに隠すので通常ここには来ない。来ても (= 窓が破棄された) トレイで生かし続ける
app.on('window-all-closed', () => {});

// macOS: Dock のアイコンをクリックしたら窓を出す
app.on('activate', () => showWindow());
