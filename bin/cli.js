// `mori ls` / run / send / read / wait / kill — 動いている Mori をコマンドラインから操作する。
// 中身は Mori の HTTP API (server/index.ts の /api/terminals 系) を呼ぶだけ。ビルド不要にするため
// dist/ に依存しない素の JS にしている (bin/mori.js がサーバーより先にここへ振り分ける)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const COMMANDS = ['ls', 'run', 'send', 'read', 'wait', 'kill'];

/** wait: busy でなく、出力がこれだけ止まっていたら落ち着いたとみなす (待機中の Claude は出力しない。実測) */
const QUIET_MS = 2000;
const POLL_MS = 500;
/** run claude: Claude の画面が出るまで待つ上限 */
const CLAUDE_START_MS = 60_000;

export const USAGE = `ターミナルの操作 (動いている Mori に対して):
  mori ls [--json]               セッションの一覧 (* は自分のいるターミナル)
  mori run <dir> [command...]    <dir> でターミナルを開き command を打つ。claude なら起動を待つ。id を出す
  mori send <id> [text...]       待機中の Claude か素のシェルに 1 行送る (text が無ければ標準入力)
  mori read <id> [--lines <n>]   画面のテキスト (既定は見えている範囲、最大で過去 1000 行)
  mori wait <id> [--timeout <s>] 実行中でなくなり出力が 2 秒止まるまで待ち、状態を出す
  mori kill <id>                 セッションを終了する
  --port <n>                     接続先 (既定: MORI_PORT、config.json の "port"、3711 の順)`;

const VALUE_OPTIONS = new Set(['--port', '--lines', '--timeout']);

/** 引数を位置引数とオプションに分ける */
export function parseArgs(args) {
  const positional = [];
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_OPTIONS.has(a)) options[a.slice(2)] = args[++i];
    else if (a === '--json') options.json = true;
    else positional.push(a);
  }
  return { positional, options };
}

/** 接続先のポート: --port > MORI_PORT (Mori のターミナルの中には必ずある) > config.json の "port" > 3711 */
export function cliPort(option, env, configPort) {
  const value = option ?? (env.MORI_PORT || configPort || 3711);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`ポート番号ではありません: ${value}`);
  return port;
}

/** wait の終了条件 */
export function settled(session, now) {
  return session.status !== 'busy' && now - session.lastOutputAt >= QUIET_MS;
}

function configPort() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.mori', 'config.json'), 'utf8')).port;
  } catch {
    return undefined;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, '');
}

/** @returns 終了コード */
export async function runCli(args) {
  const { positional, options } = parseArgs(args);
  const [command, target, ...rest] = positional;
  const port = cliPort(options.port, process.env, configPort());

  async function api(method, pathname, body) {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error(`Mori に接続できません (127.0.0.1:${port})。Mori が起動しているか確認してください`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }
  const find = async (sid) => (await api('GET', '/api/terminals')).find((s) => s.id === sid);
  const need = (value, what) => {
    if (!value) throw new Error(`${what} がありません\n\n${USAGE}`);
    return value;
  };

  const id = () => encodeURIComponent(need(target, '<id>'));

  switch (command) {
    case 'ls': {
      const sessions = await api('GET', '/api/terminals');
      if (options.json) {
        console.log(JSON.stringify(sessions, null, 2));
        return 0;
      }
      for (const s of sessions) {
        console.log(`${s.id === process.env.MORI_TERM ? '*' : ' '} ${s.id}  ${s.status.padEnd(7)}  ${s.cwd}  ${s.title}`);
      }
      return 0;
    }
    case 'run': {
      const cwd = path.resolve(need(target, '<dir>'));
      const run = rest.join(' ') || undefined;
      const session = await api('POST', '/api/terminals', { cwd, run });
      console.log(session.id);
      if (run !== 'claude') return 0;
      for (const end = Date.now() + CLAUDE_START_MS; Date.now() < end; await sleep(POLL_MS)) {
        const s = await find(session.id);
        if (!s) throw new Error('Claude を起動したターミナルが終了しました');
        if (s.status !== 'shell') return 0;
      }
      throw new Error(`Claude の画面が ${CLAUDE_START_MS / 1000} 秒たっても出ません`);
    }
    case 'send': {
      const text = rest.length > 0 ? rest.join(' ') : process.stdin.isTTY ? '' : await readStdin();
      await api('POST', `/api/terminals/${id()}/send`, { text: need(text, '送る文字列') });
      return 0;
    }
    case 'read': {
      const query = options.lines ? `?lines=${encodeURIComponent(options.lines)}` : '';
      console.log((await api('GET', `/api/terminals/${id()}/screen${query}`)).text);
      return 0;
    }
    case 'wait': {
      need(target, '<id>');
      const end = options.timeout ? Date.now() + Number(options.timeout) * 1000 : Infinity;
      for (let first = true; ; first = false) {
        const s = await find(target);
        if (!s && first) throw new Error('セッションが見つかりません');
        if (!s) {
          console.log('exited');
          return 0;
        }
        if (settled(s, Date.now())) {
          console.log(s.status);
          return 0;
        }
        if (Date.now() >= end) {
          console.error(`${options.timeout} 秒たっても終わりません (${s.status})`);
          return 1;
        }
        await sleep(POLL_MS);
      }
    }
    case 'kill': {
      const { ok } = await api('POST', `/api/terminals/${id()}/kill`);
      if (!ok) throw new Error('セッションが見つかりません');
      return 0;
    }
    default:
      throw new Error(USAGE);
  }
}
