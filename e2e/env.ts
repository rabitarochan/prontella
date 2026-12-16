// e2e の置き場とポート。serve.mjs (サーバーを起動する側) と同じ値を使う。

import path from 'node:path';

/** 使い捨ての作業場所 (ホームと git リポジトリー)。vt/ は .gitignore 済み。 */
export const BASE = path.resolve(import.meta.dirname, '..', 'vt', 'e2e');
// ユーザーが常用する本物 (3711) とも、手動の隔離検証 (47xx) とも重ならないポート
export const PORT = Number(process.env.E2E_PORT ?? 4799);
// `localhost` ではなく 127.0.0.1: サーバーは 127.0.0.1 にしか listen しない
export const APP = `http://127.0.0.1:${PORT}`;

/**
 * テスト用のリポジトリー。**テスト 1 本につき 1 つ**使う — サーバーとセッション (PTY) は
 * 全テストで共有するので、同じ worktree を使い回すと、前のテストのターミナルが次のテストの
 * タイルに現れる。名前は末尾一致で選べるよう、互いの末尾にならないものにする。
 */
export const REPOS = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
  'mike',
] as const;
export type Repo = (typeof REPOS)[number];

export const repoDir = (name: Repo): string => path.join(BASE, name);

/**
 * 「以前のセッション」のテストが使う会話の記録 (serve.mjs が同じ値で、使い捨てのホームに置く)。
 * 実物の Claude は起動しない — Claude Code が残す形のファイルを置いてあるだけ。
 */
export const HISTORY = {
  repo: 'juliet',
  older: { id: '11111111-1111-4111-8111-111111111111', prompt: 'e2e first conversation', reply: 'first reply' },
  newer: { id: '22222222-2222-4222-8222-222222222222', prompt: 'e2e second conversation', reply: 'second reply' },
} as const;

/** 「再起動のあとの復元」のテストが使う会話の記録 (同上)。 */
export const RESTORE = {
  repo: 'mike',
  conversation: { id: '33333333-3333-4333-8333-333333333333', prompt: 'e2e restored conversation', reply: 'restored reply' },
} as const;

/** serve.mjs が書く、サーバーの pid。 */
export const PID_FILE = path.join(BASE, 'server.pid');
/** これを置いてからサーバーを終わらせると、serve.mjs が同じホームとポートで起動し直す。 */
export const RESTART_FILE = path.join(BASE, 'restart');
