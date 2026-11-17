// セッション id → kind ('pty' | 'sdk') のレジストリ。
// /api/terminals の一覧は生きているセッションしか返さないため、終了した
// セッションのタブ (最後の内容を見せるために残す) は kind をここから引く。
// 未知の id は 'pty' 扱い (kind 導入前のレイアウト永続化との互換)。

const kinds = new Map<string, 'pty' | 'sdk'>();

export function recordSessionKinds(sessions: { id: string; kind?: string }[]): void {
  for (const s of sessions) {
    if (s.kind === 'pty' || s.kind === 'sdk') kinds.set(s.id, s.kind);
  }
}

export function sessionKind(id: string): 'pty' | 'sdk' {
  return kinds.get(id) ?? 'pty';
}

/** レジストリーが知っている種類。このページで一度も見ていない id は undefined (不明)。 */
export function knownSessionKind(id: string): 'pty' | 'sdk' | undefined {
  return kinds.get(id);
}

/**
 * タイルが持つセッション id を、ターミナル側 (pty) とエージェント側 (sdk) に分ける。
 *
 * 種類の出どころは 2 つ: 生きていれば一覧の値、終了済みならレジストリー (このページで
 * 一度でも生きているのを見た id)。どちらにも無い id は**種類不明**で、扱いは一覧が
 * 届いたかどうか (`ready`) で変わる:
 *
 * | ready | 一覧 (live) | レジストリー | 分類 |
 * |-------|-------------|--------------|------|
 * | —     | pty / sdk   | —            | 一覧の値 |
 * | —     | 無い        | pty / sdk    | レジストリーの値 (「(終了)」タブとして残る) |
 * | false | 無い        | 無い         | pty — ページを読み込んだ直後は全 id がここに落ちる。パネルは ready まで追従しないので、復元済みのターミナルのタブを先に描くためだけに使われる |
 * | true  | 無い        | 無い         | どちらでもない — ページを閉じている間に終了したセッション。workspacesStore の reconcileSessions が直後に leaf から落とす |
 *
 * 最後の行を 'pty' に落とすと、終了済みの SDK セッションをターミナル側が一度取り込んでから
 * 外すことになり、ターミナルのアクティブなタブが動く。
 */
export function partitionSessions(
  ids: string[],
  live: ReadonlyMap<string, { kind: 'pty' | 'sdk' }>,
  ready: boolean,
): { pty: string[]; sdk: string[] } {
  const pty: string[] = [];
  const sdk: string[] = [];
  for (const id of ids) {
    const kind = live.get(id)?.kind ?? kinds.get(id) ?? (ready ? undefined : 'pty');
    if (kind === 'pty') pty.push(id);
    else if (kind === 'sdk') sdk.push(id);
  }
  return { pty, sdk };
}
