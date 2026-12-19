// Electron デスクトップ版の main プロセス (スパイク。docs/adr/0001-electron-desktop-distribution.md)。
// サーバーは npm 版と同じ bin/mori.js を utilityProcess で起動し、窓はそれを表示するだけ。
// 窓を閉じてもトレイに残り、ターミナルセッションは生き続ける。終了はトレイメニューから。
import { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, shell, utilityProcess } from 'electron';
import electronUpdater from 'electron-updater';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyUpdateChannel } from './updateChannel.js';

const { autoUpdater } = electronUpdater; // CommonJS パッケージなので default から取り出す

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const assets = path.join(here, 'assets');
// ポートはサーバー (bin/mori.js) が --port > PORT > config.json の "port" > 3711 の順で決め、ready で
// 知らせてくる。MORI_DESKTOP_PORT は開発用 (本物の deck と並べて起動する) で、指定すれば --port で渡す
/** @type {string | null} */
let port = process.env.MORI_DESKTOP_PORT || null;
let origin = '';
// タイトルバー統合: OS のタイトルバーを消し、ウィンドウボタンだけをページ右上に重ねる。
// 背景は透明にしてページ側のヘッダーの色を透かす。高さはワークスペースのタブ行 (.ws-header) に合わせる。
// macOS は信号ボタンが左上の Rail に重なるので、対応するまで OS のタイトルバーのまま
const titleBarOverlay =
  process.platform === 'darwin' ? undefined : { color: '#00000000', symbolColor: '#888888', height: 36 };

app.setName('Mori');
// Windows の通知・タスクバーのグループ化に使う ID。electron-builder.yml の appId と揃える。
// 開発用の起動 (electron.exe) は別 ID にする: 通知を出すと Electron がこの ID のショートカットを
// スタートメニューに作り (Electron.lnk)、同じ ID だとパッケージ版のタスクバーまで Electron のアイコンになる
app.setAppUserModelId(app.isPackaged ? 'io.github.rabitarochan.mori' : 'io.github.rabitarochan.mori.dev');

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

/**
 * サーバーを起動し、待ち受けまで待つ。
 * @returns {Promise<string | null>} 起動できなければその理由、できれば null
 */
function startServer() {
  // 隔離検証用: サーバーにだけ別の USERPROFILE を渡す (= ~/.mori を差し替える)。
  // Electron 本体の USERPROFILE を差し替えると Chromium が STATUS_BREAKPOINT で落ちるため
  // (実測)、pj-isolated-verify の「USERPROFILE を差し替えて起動」はこの形でしか使えない
  const { MORI_DESKTOP_SERVER_USERPROFILE: serverHome, ...env } = process.env;
  if (serverHome) env.USERPROFILE = serverHome;
  // 再起動のときは初回に決まったポートを明示する (窓の origin = localStorage の保存先を変えないため)
  const args = port ? ['--port', port, '--no-open'] : ['--no-open'];
  server = utilityProcess.fork(path.join(root, 'bin/mori.js'), args, {
    env,
    stdio: 'pipe',
    serviceName: 'Mori Server',
  });
  // 終了時のダイアログに理由を出すため、サーバーが最後に出した [mori] の行を覚えておく
  let lastError = '';
  server.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr?.on('data', (d) => {
    process.stderr.write(`[server] ${d}`);
    const line = String(d).split(/\r?\n/).findLast((l) => l.startsWith('[mori]'));
    if (line) lastError = line.replace(/^\[mori\]\s*/, '');
  });
  // 起動の確認は、この子プロセス自身からの ready を待つ (bin/mori.js)。ポートへの疎通で判定すると、
  // 同じポートで別の mori が動いているときにそちらを映してしまう (2026-11-20 実測)
  return new Promise((resolve) => {
    let ready = false;
    const timer = setTimeout(() => resolve('サーバーが 30 秒以内に起動しませんでした。'), 30_000);
    server?.on('message', (msg) => {
      if (msg?.type !== 'ready' || ready) return;
      ready = true;
      clearTimeout(timer);
      port = String(msg.port);
      origin = `http://127.0.0.1:${port}`;
      resolve(null);
    });
    server?.on('exit', (code) => {
      server = null;
      if (!ready) {
        clearTimeout(timer);
        resolve(lastError || `サーバーが起動中に終了しました (exit ${code})。`);
        return;
      }
      if (!quitting) void restartServer(code, lastError);
    });
  });
}

// ---- サーバーの自動再起動 ----------------------------------------------------------
// サーバーが予期せず落ちたら、アプリは生かしたままサーバーだけを起動し直す (プロセスを分けた利点)。
// 窓はそのまま — 画面側は WebSocket を張り直す (開発時の tsx watch の再起動と同じ経路)。
// 動いているコマンドとエージェントはサーバーと一緒に止まり、ターミナルは新しいサーバーが開き直す
// (server/terminalRestore.ts)。落ち続けるときは止める

const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 3;
/** @type {number[]} 直近の再起動の時刻 */
const restartTimes = [];

/**
 * @param {number} code
 * @param {string} reason サーバーが最後に出したメッセージ
 */
async function restartServer(code, reason) {
  const now = Date.now();
  while (restartTimes.length > 0 && now - restartTimes[0] > RESTART_WINDOW_MS) restartTimes.shift();
  if (restartTimes.length >= MAX_RESTARTS_IN_WINDOW) {
    dialog.showErrorBox(
      'Mori',
      `サーバーが短時間に繰り返し終了したため、アプリを終了します (exit ${code})。${reason ? `\n\n${reason}` : ''}`,
    );
    quit();
    return;
  }
  restartTimes.push(now);
  console.error(`[desktop] server exited (exit ${code}); restarting`);
  const failure = await startServer();
  if (failure) {
    if (quitting) return;
    dialog.showErrorBox('Mori', `サーバーを再起動できなかったため、アプリを終了します。\n\n${failure}`);
    quit();
    return;
  }
  console.log('[desktop] server restarted');
  notify(
    'Mori のサーバーを再起動しました',
    'サーバーが予期せず終了したため起動し直しました。ターミナルは開き直しました。止まったコマンドはプロンプトに入れてあります (Enter で実行)。',
  );
}

/**
 * @param {string} title
 * @param {string} body
 * @param {() => void} [onClick]
 */
function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(assets, 'icon.png') });
  if (onClick) n.on('click', onClick);
  n.show();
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

/**
 * セッションが動いていれば、止まることを確認する。続けてよければ true。
 * @param {string} message 確認の見出し
 * @param {string} action 続行ボタンの文言
 */
async function confirmStopSessions(message, action) {
  const n = await liveSessionCount();
  if (n === 0) return true;
  const detail =
    n === null
      ? `動いているセッションを確認できませんでした。${action}すると、ターミナルとエージェントはすべて止まります。`
      : `${n} 個のセッション (ターミナル / エージェント) が動いています。${action}すると、すべて止まります。\n\n次に起動したとき、ターミナルは元の場所に開き直します。Claude Code は会話の続きから開き、実行中だったコマンドはプロンプトに入れておきます (Enter で実行)。`;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'Mori',
    message,
    detail,
    buttons: [action, 'キャンセル'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
}

/** トレイの「終了」 */
async function confirmAndQuit() {
  if (await confirmStopSessions('Mori を終了しますか?', '終了')) quit();
}

function quit() {
  quitting = true;
  app.quit();
}

function createTray() {
  tray = new Tray(path.join(assets, 'tray.png'));
  tray.setToolTip('Mori');
  tray.on('click', () => showWindow());
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const items = [
    { label: `Mori ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    { label: 'Mori を開く', click: () => showWindow() },
  ];
  if (pendingVersion) {
    items.push({ label: `再起動して ${pendingVersion} に更新`, click: () => void restartToUpdate() });
  }
  items.push({ type: 'separator' }, { label: '終了', click: () => void confirmAndQuit() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

// ---- 自動更新 (electron-updater) ------------------------------------------------
// 新しい版はバックグラウンドで落としておき、適用は利用者が選んだとき
// (トレイの「再起動して更新」、または普通に終了したとき) に行う。適用には
// サーバーの再起動が要り、ターミナルセッションは切れるため (docs/adr/0001)。

/** ダウンロード済みで適用待ちの版 */
/** @type {string | null} */
let pendingVersion = null;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function setupUpdater() {
  // 開発中 (npm run desktop) は更新しない。app-update.yml が無く、更新するものも無い
  if (!app.isPackaged) return;
  // 検証用: 配信元をローカルの HTTP サーバー等に差し替える (GitHub に公開せずに更新の流れを試す)
  const feed = process.env.MORI_UPDATE_FEED_URL;
  if (feed) autoUpdater.setFeedURL({ provider: 'generic', url: feed });
  autoUpdater.on('update-downloaded', (info) => {
    pendingVersion = info.version;
    updateTrayMenu();
    notify(
      `Mori ${info.version} に更新できます`,
      'クリックするか、トレイメニューの「再起動して更新」で適用します。終了したときにも適用されます。',
      () => void restartToUpdate(),
    );
  });
  autoUpdater.on('error', (err) => console.error('[updater]', err?.message ?? err));
  const check = () => {
    // 確認のたびに読む: config.json の "updateChannel" の書き換えが、再起動なしで次の確認から効く
    let config = null;
    try {
      config = fs.readFileSync(path.join(os.homedir(), '.mori', 'config.json'), 'utf8');
    } catch {
      // 無ければ安定版
    }
    applyUpdateChannel(autoUpdater, config);
    return autoUpdater.checkForUpdates().catch((err) => console.error('[updater]', err?.message ?? err));
  };
  void check();
  setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

async function restartToUpdate() {
  if (!pendingVersion) return;
  if (!(await confirmStopSessions(`再起動して Mori ${pendingVersion} に更新しますか?`, '再起動'))) return;
  quitting = true;
  // isSilent: インストーラーの画面を出さない / isForceRunAfter: 更新後に起動し直す
  autoUpdater.quitAndInstall(true, true);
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
  // Electron には既定の右クリックメニューが無い。ページが自前で扱わない所 (チャットの入力欄・
  // 本文など) に、ブラウザーと同じ編集のメニューを出す。ターミナル・エディター・一覧は自前で扱う
  win.webContents.on('context-menu', (_e, { isEditable, editFlags, selectionText }) => {
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = isEditable
      ? [
          { label: '切り取り', role: 'cut', enabled: editFlags.canCut },
          { label: 'コピー', role: 'copy', enabled: editFlags.canCopy },
          { label: '貼り付け', role: 'paste', enabled: editFlags.canPaste },
          { type: 'separator' },
          { label: 'すべて選択', role: 'selectAll', enabled: editFlags.canSelectAll },
        ]
      : selectionText.trim()
        ? [{ label: 'コピー', role: 'copy' }]
        : [];
    if (items.length > 0) Menu.buildFromTemplate(items).popup();
  });
  // バツで閉じても終了しない: 隠してトレイに残す。セッションはサーバーの中で生き続ける
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win?.hide();
    if (!hintShown) {
      hintShown = true;
      notify(
        'Mori はトレイで動いています',
        'ターミナルとエージェントはそのまま動き続けます。終了するにはトレイアイコンを右クリックしてください。',
      );
    }
  });
  win.on('closed', () => (win = null));
}

async function main() {
  const failure = await startServer();
  if (failure) {
    dialog.showErrorBox('Mori', `Mori を起動できませんでした。\n\n${failure}`);
    quit();
    return;
  }
  createTray();
  createWindow();
  setupUpdater();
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
