// Electron デスクトップ版の main プロセス (スパイク。docs/adr/0001-electron-desktop-distribution.md)。
// サーバーは npm 版と同じ bin/mori.js を utilityProcess で起動し、窓はそれを表示するだけ。
import { app, BrowserWindow, shell, utilityProcess, dialog } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// 既定は npm 版と同じ 3711。開発中は本物の deck と衝突しないよう MORI_DESKTOP_PORT で逃がす
const port = process.env.MORI_DESKTOP_PORT ?? '3711';
const origin = `http://127.0.0.1:${port}`;

app.setName('Mori');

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
let quitting = false;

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
    app.quit();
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

async function main() {
  startServer();
  if (!(await waitReady())) {
    dialog.showErrorBox('Mori', `サーバーの起動を確認できませんでした: ${origin}`);
    app.quit();
    return;
  }
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    autoHideMenuBar: true,
    title: 'Mori',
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
  win.on('closed', () => (win = null));
  await win.loadURL(origin);
}

app.on('before-quit', () => {
  quitting = true;
  server?.kill();
});

app.on('window-all-closed', () => app.quit());
