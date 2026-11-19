import fs from 'node:fs';
import path from 'node:path';
import { metrics } from './metrics/index.js';

/**
 * repo の git 状態が変わった「かもしれない」ことをファイル監視で知る。
 *
 * GET /api/repos は repo ごとの結果をキャッシュしていて (server/index.ts)、ここが `onChange` を
 * 呼んだ repo だけ次の取得で git を起動し直す。偽陽性 (変わっていないのに呼ぶ) のコストは
 * 再計算 1 回、偽陰性 (変わったのに呼ばない) のコストは時間切れまでの古い表示。
 *
 * 判別ルールは「**現存するディレクトリーへの change だけ無視し、それ以外は全部変化とみなす**」。
 * 無視が必要なのは、`git status` がディレクトリーを読むだけで `.git` や `.git/refs/heads` に
 * change が届くことがあるため (実測)。これを変化とみなすと、自分の計算が自分のキャッシュを
 * 捨て続けて毎回再計算になる。一方、状態が変わる操作はファイルの change か、作成・削除・改名
 * (rename) を必ず伴う。
 *
 * 真理値表 (2026-11-19、Windows 11 / Node 24.21 / git 2.56):
 *  - 読み取り (status・status --ignored・worktree list・for-each-ref・log・stash list・全ファイル読み)
 *    115 試行 → 発火 0。実リポジトリー 23 ルートへの status × 4 巡 + worktree list → 発火 0
 *  - 変更 (追跡ファイルの編集・追記、未追跡の作成・削除、mkdir、add、commit、branch、checkout、
 *    update-ref、pack-refs、config、linked worktree 側の編集・add・commit・reset・stash、
 *    worktree add / remove、.git/info/exclude の直接編集) → 全試行で発火
 *
 * **Windows だけで動かす**。上の表は Windows の ReadDirectoryChangesW でしか測っていない。
 * macOS (FSEvents) と Linux (inotify を全ディレクトリーに張る) はイベントの形もコストも違うので、
 * 測るまでは監視なし = ポーリングのたびに計算する従来動作のままにする。
 */

type Listener = (type: string, file: string | null) => void;
export type WatchFn = (dir: string, onEvent: Listener, onError: () => void) => { close(): void };

export interface RepoWatch {
  /**
   * key (repo) の監視対象を dirs にする。prune=false は「足りないものを足すだけ」。
   * 戻り値は dirs を全部監視できているか — false なら呼び出し側は時間切れを短くする。
   */
  sync(key: string, dirs: string[], prune: boolean): boolean;
  /**
   * 「これから計算する」の合図。以後の変化を再び onChange で知らせる。
   * 一度知らせた後は次の arm まで黙る (ビルド中の数万イベントで毎回 stat しないため)。
   */
  arm(key: string): void;
  /** key の監視を全部やめる。 */
  drop(key: string): void;
  /** dir 自身かその配下を根にしている監視を閉じる (その worktree を消す前に呼ぶ)。 */
  releaseUnder(dir: string): void;
  stats(): { watchedRepos: number; watchedRoots: number };
}

interface Root {
  dir: string;
  /** 監視を張ったときのディレクトリーの識別子。同じパスに別物が作り直されたら張り替える。 */
  identity: bigint;
  handle: { close(): void };
}

interface Entry {
  roots: Map<string, Root>;
  /** onChange 済みで、次の arm を待っている。 */
  quiet: boolean;
}

const eventCount = metrics.counter('repos.watch.events');
const firedCount = metrics.counter('repos.watch.fired');

const normalize = (p: string): string => {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 他の要素の配下にあるディレクトリーを除く (親の再帰監視が覆うので二重に張らない)。 */
function outermost(dirs: string[]): string[] {
  const unique = [...new Map(dirs.map((d) => [normalize(d), path.resolve(d)])).values()];
  return unique.filter((dir) => !unique.some((other) => other !== dir && isInside(other, dir)));
}

const defaultWatch: WatchFn = (dir, onEvent, onError) => {
  // persistent: false — 監視だけでプロセスを生かさない (サーバーは listen ソケットで生きている)
  const watcher = fs.watch(dir, { recursive: true, persistent: false }, (type, file) =>
    onEvent(type, file === null ? null : String(file)),
  );
  watcher.on('error', onError);
  return watcher;
};

function defaultIdentity(dir: string): bigint | null {
  try {
    const stat = fs.statSync(dir, { bigint: true });
    return stat.isDirectory() ? stat.ino : null;
  } catch {
    return null;
  }
}

function defaultIsDirectory(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false; // もう無い = ファイルだったかもしれないので、無視しない側に倒す
  }
}

export function createRepoWatch(opts: {
  /** cause は調査用の説明 (どのイベントで変化とみなしたか)。パスを含むので匿名メトリクスには載せない。 */
  onChange: (key: string, cause: string) => void;
  /** 既定は Windows のみ true (冒頭のコメント参照)。 */
  supported?: boolean;
  watch?: WatchFn;
  identity?: (dir: string) => bigint | null;
  isDirectory?: (abs: string) => boolean;
}): RepoWatch {
  const supported = opts.supported ?? process.platform === 'win32';
  const watch = opts.watch ?? defaultWatch;
  const identity = opts.identity ?? defaultIdentity;
  const isDirectory = opts.isDirectory ?? defaultIsDirectory;
  const entries = new Map<string, Entry>();

  function fire(key: string, entry: Entry, cause: string): void {
    if (entry.quiet) return;
    entry.quiet = true;
    firedCount.add();
    opts.onChange(key, cause);
  }

  function closeRoot(entry: Entry, rootKey: string): void {
    const root = entry.roots.get(rootKey);
    if (!root) return;
    entry.roots.delete(rootKey);
    try {
      root.handle.close();
    } catch {
      // 既に閉じている
    }
  }

  function onEvent(key: string, rootKey: string, type: string, file: string | null): void {
    eventCount.add();
    const entry = entries.get(key);
    const root = entry?.roots.get(rootKey);
    if (!entry || !root) return;
    if (file !== null && path.isAbsolute(file)) {
      // 監視しているディレクトリー自身が消えた合図 (配下の変化は相対パスで届く)。
      // **閉じないとイベントが止まらない**: 実測で 1 秒に 24 万件届き続けた。
      closeRoot(entry, rootKey);
      fire(key, entry, `root gone: ${root.dir}`);
      return;
    }
    if (entry.quiet) return;
    if (type === 'change' && file !== null && isDirectory(path.join(root.dir, file))) return;
    fire(key, entry, `${type}: ${file === null ? '(unknown)' : path.join(root.dir, file)}`);
  }

  return {
    sync(key, dirs, prune) {
      if (!supported) return false;
      let entry = entries.get(key);
      if (!entry) {
        entry = { roots: new Map(), quiet: false };
        entries.set(key, entry);
      }
      const current = entry;
      const wanted = outermost(dirs);
      const wantedKeys = new Set(wanted.map(normalize));
      if (prune) {
        for (const rootKey of [...current.roots.keys()]) {
          if (!wantedKeys.has(rootKey)) closeRoot(current, rootKey);
        }
      }
      let complete = true;
      for (const dir of wanted) {
        const rootKey = normalize(dir);
        const id = identity(dir);
        const existing = current.roots.get(rootKey);
        if (existing) {
          if (id !== null && existing.identity === id) continue;
          // 消えた、または同じパスに別のディレクトリーが作り直された (古いハンドルは前の実体を見ている)
          closeRoot(current, rootKey);
        }
        if (id === null) {
          complete = false;
          continue;
        }
        try {
          const handle = watch(
            dir,
            (type, file) => onEvent(key, rootKey, type, file),
            () => {
              closeRoot(current, rootKey);
              fire(key, current, `watch error: ${dir}`);
            },
          );
          current.roots.set(rootKey, { dir, identity: id, handle });
        } catch {
          complete = false;
        }
      }
      return complete;
    },

    arm(key) {
      const entry = entries.get(key);
      if (entry) entry.quiet = false;
    },

    drop(key) {
      const entry = entries.get(key);
      if (!entry) return;
      for (const rootKey of [...entry.roots.keys()]) closeRoot(entry, rootKey);
      entries.delete(key);
    },

    releaseUnder(dir) {
      for (const [key, entry] of entries) {
        for (const [rootKey, root] of [...entry.roots]) {
          if (!isInside(dir, root.dir)) continue;
          closeRoot(entry, rootKey);
          fire(key, entry, `released: ${root.dir}`);
        }
      }
    },

    stats() {
      let watchedRoots = 0;
      for (const entry of entries.values()) watchedRoots += entry.roots.size;
      return { watchedRepos: entries.size, watchedRoots };
    },
  };
}
