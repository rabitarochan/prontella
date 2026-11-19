import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worktreeDefaultPath, writeJsonAtomic } from './config.js';

// writeJsonAtomic は os.tmpdir() 配下の使い捨てディレクトリーに対してのみテストする。
// 実 `~/.mori/config.json` には絶対に触れない(loadConfig/saveConfig 自体はここでは
// テストしない — CONFIG_FILE がモジュールスコープの定数で os.homedir() 固定のため、テストで
// 呼ぶと実設定を読み書きしてしまう)。
describe('writeJsonAtomic', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-writeJsonAtomic-'));
    file = path.join(dir, 'config.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a new file with valid JSON content', () => {
    writeJsonAtomic(file, { repos: [{ id: 'a', path: '/a', name: 'A' }] });
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      repos: [{ id: 'a', path: '/a', name: 'A' }],
    });
  });

  it('overwrites an existing file', () => {
    writeJsonAtomic(file, { repos: [] });
    writeJsonAtomic(file, { repos: [{ id: 'b', path: '/b', name: 'B' }] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      repos: [{ id: 'b', path: '/b', name: 'B' }],
    });
  });

  it('does not leave a .tmp file behind after a successful write', () => {
    writeJsonAtomic(file, { repos: [] });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('never leaves the target file containing invalid JSON, across repeated writes', () => {
    for (let i = 0; i < 5; i++) {
      writeJsonAtomic(file, { repos: [], n: i });
      expect(() => JSON.parse(fs.readFileSync(file, 'utf8'))).not.toThrow();
    }
  });

  it('creates the parent directory if it does not exist yet', () => {
    const nested = path.join(dir, 'nested', 'sub', 'config.json');
    writeJsonAtomic(nested, { repos: [] });
    expect(fs.existsSync(nested)).toBe(true);
    expect(JSON.parse(fs.readFileSync(nested, 'utf8'))).toEqual({ repos: [] });
  });
});

// loadConfig/saveConfig は CONFIG_FILE = os.homedir()/.mori/config.json をモジュール
// スコープの定数として固定しているため、実 config に触れずにテストするには os.homedir() の
// 解決先そのものを差し替える必要がある。Windows の os.homedir() は process.env.USERPROFILE を
// 都度読むため(実測済み)、それを隔離ディレクトリーに差し替えたうえで vi.resetModules() +
// 動的 import で config.ts を再評価させ、フレッシュな CONFIG_FILE を持つモジュールインスタンスを
// 得る(静的 import だとこのファイルの他の記述より先にモジュール本体が実行されてしまうため、
// 差し替えが間に合わない)。
describe('loadConfig / saveConfig (隔離 home, 実 config 非接触)', () => {
  let isolatedHome: string;
  let configDir: string;
  let configFile: string;
  let originalUserProfile: string | undefined;
  let originalHome: string | undefined;

  beforeEach(() => {
    isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-config-home-'));
    configDir = path.join(isolatedHome, '.mori');
    configFile = path.join(configDir, 'config.json');
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    process.env.USERPROFILE = isolatedHome;
    process.env.HOME = isolatedHome;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(isolatedHome, { recursive: true, force: true });
    vi.resetModules();
  });

  async function freshConfigModule() {
    return import('./config.js');
  }

  describe('CONFIG_DIR: 旧名からの移行', () => {
    const seed = (name: string, marker: string) => {
      fs.mkdirSync(path.join(isolatedHome, name, 'agent-sessions'), { recursive: true });
      fs.writeFileSync(path.join(isolatedHome, name, 'config.json'), JSON.stringify({ repos: [], marker }), 'utf8');
    };
    const markerIn = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).marker;

    it('~/.prontella だけがあれば ~/.mori へ移す (中身ごと)', async () => {
      seed('.prontella', 'p');
      const { CONFIG_DIR } = await freshConfigModule();
      expect(CONFIG_DIR).toBe(configDir);
      expect(markerIn(configDir)).toBe('p');
      expect(fs.existsSync(path.join(configDir, 'agent-sessions'))).toBe(true);
      expect(fs.existsSync(path.join(isolatedHome, '.prontella'))).toBe(false);
    });

    it('~/.claude-deck3 だけがあれば ~/.mori へ移す', async () => {
      seed('.claude-deck3', 'd');
      const { CONFIG_DIR } = await freshConfigModule();
      expect(CONFIG_DIR).toBe(configDir);
      expect(markerIn(configDir)).toBe('d');
    });

    it('旧名が両方あれば新しい方 (~/.prontella) を移し、~/.claude-deck3 は触らない', async () => {
      seed('.prontella', 'p');
      seed('.claude-deck3', 'd');
      await freshConfigModule();
      expect(markerIn(configDir)).toBe('p');
      expect(markerIn(path.join(isolatedHome, '.claude-deck3'))).toBe('d');
    });

    it('~/.mori が既にあれば旧名は触らない', async () => {
      seed('.mori', 'm');
      seed('.prontella', 'p');
      const { CONFIG_DIR } = await freshConfigModule();
      expect(CONFIG_DIR).toBe(configDir);
      expect(markerIn(configDir)).toBe('m');
      expect(markerIn(path.join(isolatedHome, '.prontella'))).toBe('p');
    });

    it('どれも無ければ ~/.mori (作らない)', async () => {
      const { CONFIG_DIR } = await freshConfigModule();
      expect(CONFIG_DIR).toBe(configDir);
    });
  });

  it('パース失敗で退避したら、同一プロセス内の 2 回目以降の loadConfig も投げ続ける({repos:[]}を返さない)', async () => {
    const configModule = await freshConfigModule();
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, '{not valid json', 'utf8');

    // 1 回目: パース失敗 → 退避 → rethrow
    expect(() => configModule.loadConfig()).toThrow();
    expect(fs.existsSync(configFile)).toBe(false); // rename 済みで元ファイルは消えている
    const corruptFiles = fs.readdirSync(configDir).filter((f) => f.includes('.corrupt-'));
    expect(corruptFiles).toHaveLength(1);

    // 2 回目・3 回目: 元ファイルは無い(ENOENT になり得る状況)が、{repos:[]} を返さず投げ続ける
    expect(() => configModule.loadConfig()).toThrow();
    expect(() => configModule.loadConfig()).toThrow();
  });

  it('トップレベルの未知キーが loadConfig→saveConfig の往復(setRepoFlags/reorderRepos 経由含む)で保持される', async () => {
    const configModule = await freshConfigModule();
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      configFile,
      JSON.stringify({ repos: [{ id: 'a', path: '/a', name: 'A' }], futureTopLevelFlag: 'kept' }),
      'utf8',
    );

    const loaded = configModule.loadConfig();
    expect(loaded.futureTopLevelFlag).toBe('kept');
    // normalizeRepoConfig は id を常に path から再導出するため、書いた 'a' そのままではない
    // (server/repoOrder.ts の normalizeRepoConfig 参照)。以降はこの実 id を使う。
    const actualId = loaded.repos[0].id;
    expect(actualId).not.toBe('a');

    // 素朴な load→save 往復
    configModule.saveConfig(loaded);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).futureTopLevelFlag).toBe('kept');

    // PUT /api/repos/order 相当(reorderRepos)を経由しても保持されること(報告された回帰の再現経路)
    const reorderResult = configModule.reorderRepos([actualId]);
    expect(reorderResult.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).futureTopLevelFlag).toBe('kept');

    // PATCH /api/repos/:id 相当(setRepoFlags)を経由しても保持されること
    const flagsResult = configModule.setRepoFlags(actualId, { pinned: true });
    expect(flagsResult.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).futureTopLevelFlag).toBe('kept');
  });

  it('parsed が null / 文字列 / 配列のときに spread で壊れず空 repos を返す', async () => {
    const configModule = await freshConfigModule();
    fs.mkdirSync(configDir, { recursive: true });

    fs.writeFileSync(configFile, 'null', 'utf8');
    expect(configModule.loadConfig()).toEqual({ repos: [] });

    fs.writeFileSync(configFile, '"just a string"', 'utf8');
    expect(configModule.loadConfig()).toEqual({ repos: [] });

    fs.writeFileSync(configFile, '[1,2,3]', 'utf8');
    expect(configModule.loadConfig()).toEqual({ repos: [] });
  });

  // ---- グループ (サイドバーで repo をまとめる単位) ----

  const readConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));

  function writeConfig(value: unknown): void {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(value), 'utf8');
  }

  it('グループを使っていない config は、読んで書き戻しても groups キーが増えない', async () => {
    const configModule = await freshConfigModule();
    writeConfig({ repos: [{ path: '/a', name: 'A' }], futureTopLevelFlag: 'kept' });

    const loaded = configModule.loadConfig();
    expect(loaded).not.toHaveProperty('groups');
    expect(configModule.listGroups()).toEqual([]);

    configModule.reorderRepos([loaded.repos[0].id]);
    expect(readConfig()).not.toHaveProperty('groups');
    expect(readConfig().repos[0]).not.toHaveProperty('group');
  });

  it('グループの作成 → 所属の付け替え → 改名 → 並び替え → 削除が config.json に往復する', async () => {
    const configModule = await freshConfigModule();
    writeConfig({
      repos: [{ path: '/a', name: 'A' }, { path: '/b', name: 'B' }],
      futureTopLevelFlag: 'kept',
    });
    const [a, b] = configModule.loadConfig().repos.map((r) => r.id);

    // 作成: id はサーバーが採番し、末尾に足される
    const work = configModule.createGroup(' Work ');
    const oss = configModule.createGroup('OSS');
    if (!work.ok || !oss.ok) throw new Error('createGroup failed');
    const workId = work.groups[0].id;
    const ossId = oss.groups[1].id;
    expect(workId).not.toBe(ossId);
    expect(readConfig().groups).toEqual([{ id: workId, name: 'Work' }, { id: ossId, name: 'OSS' }]);

    // 所属の付け替え (PUT /api/repos/order の move)
    const moved = configModule.reorderRepos([b, a], { id: a, group: workId });
    expect(moved.ok).toBe(true);
    expect(readConfig().repos.map((r: { id: string; group?: string }) => [r.id, r.group])).toEqual([
      [b, undefined],
      [a, workId],
    ]);

    // 改名
    expect(configModule.renameGroup(workId, 'Job').ok).toBe(true);
    expect(readConfig().groups[0]).toEqual({ id: workId, name: 'Job' });
    // 同名への改名は弾かれ、ファイルは変わらない
    expect(configModule.renameGroup(workId, 'OSS').ok).toBe(false);
    expect(readConfig().groups[0]).toEqual({ id: workId, name: 'Job' });

    // 並び替え
    expect(configModule.reorderGroups([ossId, workId]).ok).toBe(true);
    expect(readConfig().groups.map((g: { id: string }) => g.id)).toEqual([ossId, workId]);

    // 削除: 所属していた repo は「グループなし」へ戻り、repo 自体は残る
    const removed = configModule.deleteGroup(workId);
    expect(removed.ok).toBe(true);
    expect(readConfig().groups).toEqual([{ id: ossId, name: 'OSS' }]);
    expect(readConfig().repos.map((r: { id: string }) => r.id)).toEqual([b, a]);
    expect(readConfig().repos[1]).not.toHaveProperty('group');

    // 最後の 1 つを消すと groups キーごと消える (使っていない人の config と同じ形へ戻る)
    expect(configModule.deleteGroup(ossId).ok).toBe(true);
    expect(readConfig()).not.toHaveProperty('groups');

    // ここまでの全操作でトップレベルの未知キーを落としていない
    expect(readConfig().futureTopLevelFlag).toBe('kept');
  });

  it('不正な move は 1 バイトも書き込まない', async () => {
    const configModule = await freshConfigModule();
    writeConfig({ repos: [{ path: '/a', name: 'A' }, { path: '/b', name: 'B' }] });
    const [a, b] = configModule.loadConfig().repos.map((r) => r.id);
    const before = fs.readFileSync(configFile, 'utf8');

    expect(configModule.reorderRepos([b, a], { id: a, group: 'no-such-group' }).ok).toBe(false);
    expect(configModule.reorderRepos([b, a], { id: 'no-such-repo', group: null }).ok).toBe(false);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
  });

  it('存在しないグループを指す repo は「グループなし」として読まれる (repo は失わない)', async () => {
    const configModule = await freshConfigModule();
    writeConfig({
      repos: [
        { path: '/a', name: 'A', group: 'g1' },
        { path: '/b', name: 'B', group: 'deleted-by-hand' },
        { path: '/c', name: 'C', group: 42 },
      ],
      groups: [{ id: 'g1', name: 'Work' }, { id: '', name: 'broken' }, 'garbage'],
    });

    const loaded = configModule.loadConfig();
    expect(loaded.repos.map((r) => [r.name, r.group])).toEqual([
      ['A', 'g1'],
      ['B', undefined],
      ['C', undefined],
    ]);
    expect(loaded.groups).toEqual([{ id: 'g1', name: 'Work' }]);
  });
});

describe('worktreeDefaultPath', () => {
  const repoPath = path.join('C:', 'Users', 'me', 'ghq', 'github.com', 'me', 'mori');
  const parent = path.dirname(repoPath);

  it('nested は現行の ../<repo>.worktrees/<branch> を 1 文字も変えない', () => {
    expect(worktreeDefaultPath(repoPath, 'mori', 'feature/abc-def', 'nested')).toBe(
      path.join(parent, 'mori.worktrees', 'feature-abc-def'),
    );
    expect(worktreeDefaultPath(repoPath, 'mori', 'main', 'nested')).toBe(
      path.join(parent, 'mori.worktrees', 'main'),
    );
  });

  it('ghq は本体の兄弟 ../<repo>=<branch> に置く', () => {
    expect(worktreeDefaultPath(repoPath, 'mori', 'feature/abc-def', 'ghq')).toBe(
      path.join(parent, 'mori=feature-abc-def'),
    );
    expect(worktreeDefaultPath(repoPath, 'mori', 'main', 'ghq')).toBe(
      path.join(parent, 'mori=main'),
    );
  });

  // ghq 配置でブランチ名の区切り文字が残ると、ディレクトリーが階層化して「本体の兄弟」で
  // なくなる。両レイアウトで等しく潰れることを固定する。
  it('ディレクトリー名に使えない文字はどちらのレイアウトでも - に潰れる', () => {
    const branch = 'a\\b/c:d*e?f"g<h>i|j';
    const flat = 'a-b-c-d-e-f-g-h-i-j';
    expect(worktreeDefaultPath(repoPath, 'mori', branch, 'ghq')).toBe(
      path.join(parent, `mori=${flat}`),
    );
    expect(worktreeDefaultPath(repoPath, 'mori', branch, 'nested')).toBe(
      path.join(parent, 'mori.worktrees', flat),
    );
  });
});

describe('getWorktreeLayout / setWorktreeLayout (隔離 home, 実 config 非接触)', () => {
  let isolatedHome: string;
  let configDir: string;
  let configFile: string;
  let originalUserProfile: string | undefined;
  let originalHome: string | undefined;

  beforeEach(() => {
    isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-wt-layout-home-'));
    configDir = path.join(isolatedHome, '.mori');
    configFile = path.join(configDir, 'config.json');
    originalUserProfile = process.env.USERPROFILE;
    originalHome = process.env.HOME;
    process.env.USERPROFILE = isolatedHome;
    process.env.HOME = isolatedHome;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(isolatedHome, { recursive: true, force: true });
    vi.resetModules();
  });

  it('未設定なら nested (既定は現状維持)', async () => {
    const configModule = await import('./config.js');
    expect(configModule.getWorktreeLayout()).toBe('nested');
  });

  it('ghq を保存すると config.json に載り、読み戻せる', async () => {
    const configModule = await import('./config.js');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ repos: [], futureTopLevelFlag: 'kept' }), 'utf8');

    expect(configModule.setWorktreeLayout('ghq')).toEqual({ ok: true, layout: 'ghq' });
    const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    expect(written.worktreeLayout).toBe('ghq');
    expect(written.futureTopLevelFlag).toBe('kept'); // 他のトップレベルキーを落とさない
    expect(configModule.getWorktreeLayout()).toBe('ghq');
  });

  it('不正な値は 400 側に落ち、既存の設定を書き換えない', async () => {
    const configModule = await import('./config.js');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ repos: [], worktreeLayout: 'ghq' }), 'utf8');

    for (const bad of ['', 'GHQ', 'Nested', null, undefined, 0, {}, ['ghq']]) {
      const result = configModule.setWorktreeLayout(bad);
      expect(result.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).worktreeLayout).toBe('ghq');
  });

  it('手で壊された値 (config.json 直編集) は nested に倒れる', async () => {
    const configModule = await import('./config.js');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ repos: [], worktreeLayout: 'GHQ' }), 'utf8');
    expect(configModule.getWorktreeLayout()).toBe('nested');
  });
});
