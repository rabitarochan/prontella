// ワークスペース・タイル・ペインの回帰テスト。どれも実機の検証で見つかった不具合で、
// 単体テストは通ったまま起きていた。テスト 1 本につき worktree を 1 つ使う (env.ts)。

import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { APP, HISTORY, repoDir, RESTORE } from './env';
import {
  addWorkspace,
  editorInput,
  editorText,
  newShell,
  openFile,
  openPane,
  openWorktree,
  restartServer,
  sessionsOf,
  shellFile,
  shellReady,
  showView,
  switchWorkspace,
  termPanel,
  terminalText,
  tileOf,
  typeLine,
  workspaceTabs,
} from './support';

// 画面で捕まえられなかった例外は、どのテストでも不合格にする。React の木ごと落ちて画面が
// 真っ白 (ダークなら真っ黒) になる類の不具合は、操作の結果だけ見ていると気づけない
let pageErrors: string[] = [];

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
  await page.goto('/');
});

test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

test('ペインで作ったターミナルに、直後の打鍵が入る (本体のターミナルへ入らない)', async ({ page }) => {
  const tile = await openWorktree(page, 'alpha');
  // 本体にターミナルを 1 つ。$me を持たせて、あとで「どちらのシェルが受けたか」を見分ける
  await showView(tile, 'term');
  await newShell(termPanel(tile));
  await shellReady(page, 'alpha', tile.locator('.xterm').first(), `$me='BODY'`);

  const pane = await openPane(tile, 'right');
  await newShell(pane);
  // キーボードが新しいターミナルへ移ったら、すぐ打つ。以前は、作ったセッションが一瞬だけ
  // 本体のタブ列に現れて入力を取り、ここで打った文字が本体のシェルへ入った
  await expect(pane.locator('textarea')).toBeFocused();
  await typeLine(page, `"[$me]">o-pane.txt`);
  // ペインのシェルは $me を知らない → []。本体のシェルが受けていたら [BODY]
  await expect.poll(() => shellFile('alpha', 'o-pane.txt'), { timeout: 30_000 }).toBe('[]');
});

test('パレットで押した Enter が、ターミナルの打ちかけのコマンドを実行しない', async ({ page }) => {
  const tile = await openWorktree(page, 'bravo');
  await showView(tile, 'term');
  await newShell(termPanel(tile));
  await shellReady(page, 'bravo', tile.locator('.xterm').first());

  // 打ちかけ (Enter は押さない)
  await page.keyboard.type(`"ran">o-leak.txt`);
  // ターミナルにいるあいだ Ctrl+K はシェルへ渡すので、左端のボタンでパレットを開く
  await page.locator('.rail-search').click();
  const palette = page.getByRole('dialog');
  await expect(palette).toBeVisible();
  await page.keyboard.type('右ペイン');
  await expect(palette.locator('div.cursor-default').first()).toContainText('右ペイン');
  await page.keyboard.press('Enter');
  await expect(tile.locator('.side-pane-right')).toBeVisible();

  // 同じ Enter の続きがターミナルへ届いていれば、ここまでにコマンドが走っている
  await page.waitForTimeout(1500);
  expect(shellFile('bravo', 'o-leak.txt')).toBeNull();
  // キーボードは元のターミナルへ戻っている: 次の Enter で、打ちかけのコマンドが走る
  await page.keyboard.press('Enter');
  await expect.poll(() => shellFile('bravo', 'o-leak.txt'), { timeout: 15_000 }).toBe('ran');
});

test('ターミナルの右クリックで、選択が無ければ貼り付け、あればコピーする', async ({ page }) => {
  const tile = await openWorktree(page, 'kilo');
  await showView(tile, 'term');
  await newShell(termPanel(tile));
  const terminal = tile.locator('.xterm').first();
  await shellReady(page, 'kilo', terminal);
  // OS のクリップボードには触らない: ページの中だけの偽物に差し替える
  await page.evaluate(() => {
    const fake = { buf: '', readText: async () => fake.buf, writeText: async (text: string) => void (fake.buf = text) };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: fake });
  });
  const clip = () => page.evaluate(() => (navigator.clipboard as unknown as { buf: string }).buf);

  // 選択が無い → クリップボードの中身がシェルへ入る
  await page.evaluate(() => ((navigator.clipboard as unknown as { buf: string }).buf = '"pasted">o-paste.txt'));
  await terminal.click({ button: 'right' });
  await page.keyboard.press('Enter');
  await expect.poll(() => shellFile('kilo', 'o-paste.txt'), { timeout: 15_000 }).toBe('pasted');

  // 画面をなぞって選択 → 右クリックで、選択した文字がクリップボードへ入る
  const box = (await terminal.locator('.xterm-screen').boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height - 2, { steps: 8 });
  await page.mouse.up();
  await terminal.click({ button: 'right' });
  await expect.poll(clip).toContain('o-paste.txt');
  expect(await clip()).not.toBe('"pasted">o-paste.txt');
});

test('Ctrl+P で文字を打ったあとも、↑↓ で選択が動き、Enter で選んだファイルが開く', async ({ page }) => {
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(repoDir('lima'), `quick-${n}.txt`), `${n}\n`);
  const tile = await openWorktree(page, 'lima');
  await showView(tile, 'files');
  await page.keyboard.press('Control+p');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.type('quick');
  const rows = dialog.locator('div.cursor-default');
  await expect(rows).toHaveCount(3);

  // 以前は描画のたびに選択が先頭へ戻され、2 回押しても 3 行目に届かなかった
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(2)).toHaveClass(/\bbg-accent\b/);
  await page.keyboard.press('ArrowUp');
  await expect(rows.nth(1)).toHaveClass(/\bbg-accent\b/);
  const name = (await rows.nth(1).getAttribute('title'))!;
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(tile.locator('.editor-tab').filter({ hasText: name })).toHaveCount(1);
});

test('ワークスペースを閉じても、開き直せばファイルタブと未保存の編集が戻る', async ({ page }) => {
  const tile = await openWorktree(page, 'charlie');
  const lines = await openFile(tile, 'a.txt');
  await lines.click();
  await page.keyboard.type('UNSAVED');
  await expect(tile.locator('.editor-tab-dirty')).toHaveCount(1);

  // 別のワークスペースを足してから、元のワークスペースを閉じる
  await addWorkspace(page);
  const first = workspaceTabs(page).first();
  await first.hover(); // × は、マウスを乗せたタブにだけ出る
  await first.locator('.ws-tab-close').click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  await expect(workspaceTabs(page)).toHaveCount(1);
  await expect(page.locator('.ws-page:not([hidden]) .tile-pane')).toHaveCount(0);

  // 同じ worktree を開くと、取っておいたタイルが戻る
  const again = await openWorktree(page, 'charlie');
  await expect(again.locator('.editor-tab')).toHaveCount(1);
  await expect(again.locator('.editor-tab-dirty')).toHaveCount(1);
  await expect.poll(() => editorText(again)).toContain('UNSAVED');
});

test('ワークスペースのタブで戻ると、最後に打っていたエディターへキーボードが戻る', async ({ page }) => {
  const tile = await openWorktree(page, 'delta');
  const lines = await openFile(tile, 'a.txt');
  // ペインにターミナルを置く。戻ったとき、これがフォーカスを取りにくる
  const pane = await openPane(tile, 'right');
  await newShell(pane);
  await expect(pane.locator('textarea')).toBeFocused();

  await lines.click();
  await page.keyboard.type('A');
  await expect.poll(() => editorText(tile)).toContain('A');

  await addWorkspace(page);
  // 行って戻るたびに 1 文字。以前は 9 回中 6 回、ペインのターミナルへ入った
  for (const mark of ['B', 'C', 'D']) {
    await switchWorkspace(page, 0);
    await expect(editorInput(tileOf(page, 'delta'))).toBeFocused();
    await page.keyboard.type(mark);
    await switchWorkspace(page, 1);
  }
  await switchWorkspace(page, 0);
  await expect.poll(() => editorText(tileOf(page, 'delta'))).toContain('ABCD');
});

test('設定で、一覧のクリックを「その worktree の画面へ切り替える」にできる', async ({ page }) => {
  // コマンドパレットで切り替える (既定は「表示中のワークスペースに並べる」)
  await page.locator('.rail-search').click();
  const palette = page.getByRole('dialog');
  await expect(palette).toBeVisible();
  await page.keyboard.type('クリック');
  await expect(palette.locator('div.cursor-default').first()).toContainText('切り替える');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();

  // worktree ごとに画面 (ワークスペース) ができ、タブにはその名前が出る
  await openWorktree(page, 'foxtrot');
  await expect(workspaceTabs(page)).toHaveCount(1);
  await expect(workspaceTabs(page).first()).toContainText('foxtrot / main');
  await openWorktree(page, 'golf');
  await expect(workspaceTabs(page)).toHaveCount(2);
  await expect(workspaceTabs(page).nth(1)).toContainText('golf / main');
  // 見えているのは押した worktree だけ (並ばない)
  await expect(page.locator('.ws-page:not([hidden]) .tile-pane')).toHaveCount(1);

  // 押し直すと、増やさずにその画面へ戻る
  await openWorktree(page, 'foxtrot');
  await expect(workspaceTabs(page)).toHaveCount(2);
  await expect(workspaceTabs(page).first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.ws-page:not([hidden]) .tile-pane')).toHaveCount(1);

  // 設定は読み込み直しても残る
  await page.reload();
  await openWorktree(page, 'golf');
  await expect(workspaceTabs(page)).toHaveCount(2);
  await expect(workspaceTabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
});

test('ワークスペースのタブを、ドラッグして左右に並べ替えられる', async ({ page }) => {
  // 「1」でファイルを開いておく (何か開くまではデッキが出ていて、ヘッダーも無い)。
  // 並べ替えると画面の中身が DOM の中で動く。エディターがそれに耐えることも見る
  const tile = await openWorktree(page, 'hotel');
  await openFile(tile, 'a.txt');
  await addWorkspace(page);
  await addWorkspace(page);
  const tabs = workspaceTabs(page);
  const names = () => tabs.locator('.ws-tab-name').allTextContents();
  expect(await names()).toEqual(['1', '2', '3']);

  // 「3」を「1」の左半分へ落とす → 先頭へ。表示中のワークスペース (3) は変わらない
  await tabs.nth(2).dragTo(tabs.nth(0), { targetPosition: { x: 4, y: 10 } });
  await expect.poll(names).toEqual(['3', '1', '2']);
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

  // 並びは読み込み直しても残る
  await page.reload();
  await expect.poll(names).toEqual(['3', '1', '2']);

  // 「3」を「2」の右半分へ落とす → 末尾へ
  const last = await tabs.nth(2).boundingBox();
  await tabs.nth(0).dragTo(tabs.nth(2), { targetPosition: { x: (last?.width ?? 72) - 4, y: 10 } });
  await expect.poll(names).toEqual(['1', '2', '3']);

  // ファイルを開いている「1」を出したまま、ほかのタブを先頭へ動かす。エディターは生きている
  await switchWorkspace(page, 0);
  // エディターに印を付けておく。並べ替えで作り直されたら、印は消える
  const kept = tileOf(page, 'hotel').locator('.monaco-editor').first();
  await expect(kept).toBeVisible();
  await kept.evaluate((el) => el.setAttribute('data-e2e-kept', '1'));
  await tabs.nth(2).dragTo(tabs.nth(0), { targetPosition: { x: 4, y: 10 } });
  await expect.poll(names).toEqual(['3', '1', '2']);
  await expect.poll(() => editorText(tileOf(page, 'hotel'))).toContain('hotel');

  // 別のワークスペース (「2」) でもファイルを開いて、それを先頭へ動かす。裏に回っている
  // エディターも、表示中のエディターも、DOM の中を動く
  await switchWorkspace(page, 2);
  const other = await openWorktree(page, 'india');
  await openFile(other, 'a.txt');
  // タブを並べ替えても、画面 (.ws-page) の DOM での並びは変えない。開発モードの React は、
  // 一覧の中で動いた部品の effect を片付けて作り直す。エディターのライブラリーはそれに
  // 耐えず、破棄したエディターを触って画面ごと落ちた (本番ビルドでは起きないので、ここでは
  // 並びが動かないことを見る)
  const pageOrder = () =>
    page.locator('.ws-page').evaluateAll((els) => els.map((el) => el.getAttribute('data-workspace')));
  const before = await pageOrder();
  expect(before).toHaveLength(3);
  await tabs.nth(2).dragTo(tabs.nth(0), { targetPosition: { x: 4, y: 10 } });
  await expect.poll(names).toEqual(['2', '3', '1']);
  expect(await pageOrder()).toEqual(before);
  await expect.poll(() => editorText(tileOf(page, 'india'))).toContain('india');
  await switchWorkspace(page, 2);
  await expect.poll(() => editorText(tileOf(page, 'hotel'))).toContain('hotel');
  // 並べ替えても、最初のエディターは同じもの (作り直されていない)
  await expect(tileOf(page, 'hotel').locator('.monaco-editor[data-e2e-kept]')).toHaveCount(1);
});

test('上限に張り付いた右ペインの境目を広げる方向へ引いても、保存した幅が縮まない', async ({ page }) => {
  const tile = await openWorktree(page, 'echo');
  await openPane(tile, 'right');
  const frame = tile.locator('.side-pane-frame-right');
  const handle = tile.locator('.pane-resizer-right');
  const width = async () => Math.round((await frame.boundingBox())?.width ?? 0);
  const saved = () =>
    page.evaluate(() => {
      const doc = JSON.parse(localStorage.getItem('mori.workspaces') ?? 'null');
      const ws = doc?.workspaces.find((w: { id: string }) => w.id === doc.activeId);
      return ws?.root?.panes?.right?.size ?? null;
    });
  const drag = async (dx: number) => {
    const box = await handle.boundingBox();
    if (!box) throw new Error('境目が見つかりません');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 8 });
    await page.mouse.up();
  };

  // 広い画面で幅を決める
  const before = await width();
  await drag(-80);
  const chosen = await width();
  expect(chosen).toBe(before + 80);
  await expect.poll(saved).toBe(chosen);

  // タイルが狭くなると、ペインはタイルの半分までに抑えられる (保存した幅はそのまま)
  await page.setViewportSize({ width: 900, height: 900 });
  await expect.poll(width).toBeLessThan(chosen);
  expect(await saved()).toBe(chosen);

  // 抑えられている境目を、さらに広げる方向へ引く。以前は保存した幅がここで縮んだ
  await drag(-300);
  await page.waitForTimeout(300);
  expect(await saved()).toBe(chosen);

  // 画面を戻すと、決めた幅に戻る
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect.poll(width).toBe(chosen);
});

test('ペインの「以前のセッション」から、会話の続きを CLI でもエージェントでも開ける', async ({ page }) => {
  const repo = HISTORY.repo;
  const tile = await openWorktree(page, repo);
  const pane = await openPane(tile, 'right');

  // 空のペインに一覧が出る: 新しい順で、見出しは最初の指示
  const rows = pane.locator('.session-history .chat-resume-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(HISTORY.newer.prompt);
  await expect(rows.nth(1)).toContainText(HISTORY.older.prompt);

  // 新しい方を CLI で開く: ペインにターミナルができ、Claude が「この会話の続き」として打ち込まれる
  await rows.nth(0).locator('[data-resume-as="cli"]').click();
  await expect(pane.locator('.xterm')).toBeVisible();
  await expect.poll(async () => (await sessionsOf(repo)).filter((s) => s.kind === 'pty').length).toBe(1);
  const [terminal] = (await sessionsOf(repo)).filter((s) => s.kind === 'pty');
  await expect
    .poll(() => terminalText(terminal.id), { timeout: 30_000 })
    .toContain(`--resume${HISTORY.newer.id}`);

  // 開いた会話は、タブ列の履歴ボタンの一覧では再開できず、そのタブへの案内になる
  await pane.locator('[data-session-history]').click();
  const menu = page.locator('.chat-history-menu');
  const menuRows = menu.locator('.chat-resume-item');
  await expect(menuRows).toHaveCount(2);
  await expect(menuRows.nth(0).locator('.session-history-open')).toBeVisible();
  await expect(menuRows.nth(0).locator('[data-resume-as]')).toHaveCount(0);
  await expect(menuRows.nth(1).locator('[data-resume-as]')).toHaveCount(2);
  // 画面を通さずに頼んでも、サーバーが断る (同じ会話を 2 か所から書かせない)
  const refused = await page.request.post('/api/agents', { data: { cwd: repoDir(repo), session: HISTORY.newer.id } });
  expect(refused.status()).toBe(409);
  // 会話 ID の形でない値は、シェルへ流さずに断る
  const malformed = await page.request.post('/api/terminals', {
    data: { cwd: repoDir(repo), run: 'claude', resume: `${HISTORY.older.id}; calc` },
  });
  expect(malformed.status()).toBe(400);

  // もう一方をエージェントで開く: チャットのタブに、それまでのやり取りが出る
  await menuRows.nth(1).locator('[data-resume-as="agent"]').click();
  await expect(menu).toBeHidden();
  const chat = pane.locator('.chat-view');
  await expect(chat.locator('.chat-user-text').filter({ hasText: HISTORY.older.prompt })).toBeVisible();
  await expect(chat).toContainText(HISTORY.older.reply);
});
test('サーバーを起動し直すと、ターミナルが元の場所 (本体・右ペイン・下ペイン) に開き直される', async ({ page }) => {
  test.setTimeout(120_000);
  const { repo, conversation } = RESTORE;
  const tile = await openWorktree(page, repo);
  const right = await openPane(tile, 'right');
  const bottom = await openPane(tile, 'bottom');

  // 本体のシェルは、下のフォルダーへ移ってからコマンドを実行したまま。右ペインはシェルだけ、下ペインは
  // 会話を開いた Claude
  await showView(tile, 'term');
  await newShell(termPanel(tile));
  const body = termPanel(tile).locator('.xterm');
  await shellReady(page, repo, body, 'New-Item -ItemType Directory o-sub -Force | Out-Null');
  const command = 'Add-Content o-runs.txt x; Start-Sleep 600';
  await typeLine(page, 'cd o-sub');
  await typeLine(page, command);
  const runs = () => shellFile(repo, 'o-sub/o-runs.txt')?.split(/\r?\n/).length ?? 0;
  await expect.poll(runs).toBe(1);
  await newShell(right);
  await shellReady(page, repo, right.locator('.xterm'), `$me='OLD'`);
  await bottom.locator('[data-resume-as="cli"]').first().click();
  await expect(bottom.locator('.xterm')).toBeVisible();

  // どの場所がどの端末を持っているか (画面が保存している配置)
  const placed = () =>
    page.evaluate((name) => {
      const find = (n: any): any =>
        n?.type === 'leaf' ? (n.root.endsWith(name) ? n : null) : (n?.children ?? []).map(find).find(Boolean);
      const doc = JSON.parse(localStorage.getItem('mori.workspaces')!);
      const leaf = doc.workspaces.map((w: any) => find(w.root)).find(Boolean);
      return { body: leaf.sessions, right: leaf.panes.right.sessions, bottom: leaf.panes.bottom.sessions };
    }, repo);
  const before = await placed();
  expect([before.body.length, before.right.length, before.bottom.length]).toEqual([1, 1, 1]);
  const ids = async () => (await sessionsOf(repo)).map((s) => s.id).sort();
  const live = await ids();
  expect(live).toEqual([...before.body, ...before.right, ...before.bottom].sort());
  await page.waitForTimeout(1_500); // 一覧の保存は 1 秒ごと

  // 1 回目: 画面を開いたまま (サーバーだけが落ちて起動し直したとき)。2 回目: 画面も読み込み直す (更新の適用)
  for (const reload of [false, true]) {
    await restartServer();
    expect(await ids()).toEqual(live);
    // 落ちたサーバーの下にいた Claude は、自分の終了を新しいサーバーへ知らせてくる。これで復元した端末を
    // 「Claude は終わった」と見なすと、次の起動でシェルになる (2 周目の --resume で確かめる)
    await fetch(`${APP}/api/agent-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Deck-Term': before.bottom[0] },
      body: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: conversation.id, reason: 'other' }),
    });
    if (reload) await page.reload();
    for (const area of [termPanel(tile), right, bottom]) await expect(area.locator('.xterm')).toBeVisible();

    // 右ペインのシェルは新しいもの ($me は消えている) で、打鍵を受ける
    // (画面が繋ぎ直すまでの打鍵は捨てられるので、届くまで打ち直す)
    const file = `o-restored-${reload}.txt`;
    await expect(async () => {
      await right.locator('.xterm').click();
      await typeLine(page, `"[$me]">${file}`);
      await expect.poll(() => shellFile(repo, file), { timeout: 3_000 }).toBe('[]');
    }).toPass({ timeout: 45_000 });
    // 下ペインは、同じ会話の続きとして Claude を起動している
    await expect
      .poll(() => terminalText(before.bottom[0]), { timeout: 30_000 })
      .toContain(`--resume${conversation.id}`);

    // 本体は、コマンドを実行したフォルダーで開き、そのコマンドをプロンプトに打ち込んだだけで止まっている
    const ran = runs();
    await expect
      .poll(() => terminalText(before.body[0]), { timeout: 30_000 })
      .toContain(`o-sub>${command.replace(/\s/g, '')}`);
    await page.waitForTimeout(1_000);
    expect(runs()).toBe(ran);
    // Enter で実行される (待っているあいだの Enter はコマンドの後ろに溜まるだけなので、打ち直してよい)
    await expect(async () => {
      await body.click();
      await page.keyboard.press('Enter');
      await expect.poll(runs, { timeout: 3_000 }).toBe(ran + 1);
    }).toPass({ timeout: 45_000 });
    expect(await placed()).toEqual(before);
    await page.waitForTimeout(1_500);
  }
});