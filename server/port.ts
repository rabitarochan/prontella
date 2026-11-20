// 待ち受けポートの解決 (bin/mori.js から使う。npm 版とデスクトップ版の共通)。
// 優先順: --port > 環境変数 PORT > config.json の "port" > 既定 3711。
// 明示された値が不正なら既定へ黙って落とさずエラーにする — 落とすと「設定したのに効かない」が
// 起動時の 1 行の警告に埋もれ、別の mori とポートを取り合う原因が見えなくなる。

export const DEFAULT_PORT = 3711;

export type PortSource = 'cli' | 'env' | 'config' | 'default';
export type PortResult = { port: number; source: PortSource } | { error: string };

const LABELS: Record<Exclude<PortSource, 'default'>, string> = {
  cli: '--port',
  env: '環境変数 PORT',
  config: 'config.json の "port"',
};

function parse(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

export function resolvePort(cli: string | undefined, env: string | undefined, config: unknown): PortResult {
  const candidates: [Exclude<PortSource, 'default'>, unknown][] = [
    ['cli', cli],
    ['env', env],
    ['config', config],
  ];
  for (const [source, value] of candidates) {
    if (value === undefined || value === null || value === '') continue;
    const port = parse(value);
    if (port === null) return { error: `${LABELS[source]} の値 ${JSON.stringify(value)} はポート番号 (1〜65535) ではありません。` };
    return { port, source };
  }
  return { port: DEFAULT_PORT, source: 'default' };
}
