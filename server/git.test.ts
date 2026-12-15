import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import iconv from 'iconv-lite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeBlameContent,
  getOperationState,
  isBlameNoSuchPathError,
  isMerging,
  parseBlamePorcelain,
  parseBranchLines,
  parseFollowLog,
  parseRemotesOutput,
  parseStatusPorcelain,
  parseUpstreamTrack,
  qualifyRef,
  resolveExplicitPushRefspec,
  resolveGitCommonDir,
  resolveGitDir,
  unquoteGitPath,
  type PushResolveInput,
  type RawBlameLine,
} from './git.js';

const US = '\x1f';
/** getLog と同じ %H%x1f%h%x1f%P%x1f%an%x1f%cI%x1f%s%x1f%D 形式の 1 コミット分を組み立てる。 */
function prettyLine(fields: {
  hash: string;
  shortHash?: string;
  parents?: string;
  author?: string;
  date?: string;
  subject: string;
  refs?: string;
}): string {
  return [
    fields.hash,
    fields.shortHash ?? fields.hash.slice(0, 7),
    fields.parents ?? '',
    fields.author ?? 'Tester',
    fields.date ?? '2026-01-01T00:00:00+09:00',
    fields.subject,
    fields.refs ?? '',
  ].join(US);
}

describe('unquoteGitPath', () => {
  it('passes through a path that git did not quote', () => {
    expect(unquoteGitPath('src/index.ts')).toBe('src/index.ts');
  });

  it('decodes octal-escaped UTF-8 bytes into the original multibyte text', () => {
    expect(unquoteGitPath('"\\346\\227\\245\\346\\234\\254\\350\\252\\236.txt"')).toBe('日本語.txt');
  });

  it('decodes escaped double quotes and backslashes', () => {
    expect(unquoteGitPath('"foo\\"bar\\\\baz"')).toBe('foo"bar\\baz');
  });
});

describe('parseStatusPorcelain', () => {
  it('1 回の --branch 出力からブランチの集計とファイル一覧の両方を作る', () => {
    const out = [
      '# branch.oid 1234567890abcdef1234567890abcdef12345678',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 M. N... 100644 100644 100644 aaa bbb staged.txt',
      '1 .M N... 100644 100644 100644 aaa bbb unstaged.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\told.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt',
      '? 日本語 file.txt',
      '',
    ].join('\n');
    const file = { origPath: null, untracked: false, conflicted: false };
    expect(parseStatusPorcelain(out)).toEqual({
      branch: {
        branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1,
        staged: 2, unstaged: 1, untracked: 1, conflicted: 1,
      },
      files: [
        { ...file, path: 'staged.txt', staged: 'M', unstaged: '.' },
        { ...file, path: 'unstaged.txt', staged: '.', unstaged: 'M' },
        { ...file, path: 'new name.txt', origPath: 'old.txt', staged: 'R', unstaged: '.' },
        { ...file, path: 'conflict.txt', staged: 'U', unstaged: 'U', conflicted: true },
        { ...file, path: '日本語 file.txt', staged: '.', unstaged: '?', untracked: true },
      ],
    });
  });
});

describe('parseRemotesOutput', () => {
  it('通常の remote (fetch/push が同一 URL) を 1 件にまとめる', () => {
    const out = ['origin\thttps://example.com/repo.git (fetch)', 'origin\thttps://example.com/repo.git (push)'].join(
      '\n',
    );
    expect(parseRemotesOutput(out)).toEqual([
      { name: 'origin', fetchUrl: 'https://example.com/repo.git', pushUrl: 'https://example.com/repo.git' },
    ]);
  });

  it('空白を含む Windows パス URL を取りこぼさない (旧 \\S+ 実装の回帰防止)', () => {
    const out = [
      'backup\tC:\\Users\\dev\\My Documents\\repo (fetch)',
      'backup\tC:\\Users\\dev\\My Documents\\repo (push)',
    ].join('\n');
    expect(parseRemotesOutput(out)).toEqual([
      { name: 'backup', fetchUrl: 'C:\\Users\\dev\\My Documents\\repo', pushUrl: 'C:\\Users\\dev\\My Documents\\repo' },
    ]);
  });

  it('fetch と push で異なる URL を別フィールドに割り当てる', () => {
    const out = [
      'origin\thttps://example.com/fetch-repo.git (fetch)',
      'origin\thttps://example.com/push-repo.git (push)',
    ].join('\n');
    expect(parseRemotesOutput(out)).toEqual([
      { name: 'origin', fetchUrl: 'https://example.com/fetch-repo.git', pushUrl: 'https://example.com/push-repo.git' },
    ]);
  });

  it('空行や remote 行以外の余計な行を無視する', () => {
    const out = [
      '',
      'origin\thttps://example.com/repo.git (fetch)',
      'not a remote line',
      'origin\thttps://example.com/repo.git (push)',
      '',
    ].join('\n');
    expect(parseRemotesOutput(out)).toEqual([
      { name: 'origin', fetchUrl: 'https://example.com/repo.git', pushUrl: 'https://example.com/repo.git' },
    ]);
  });

  it('複数 remote を name ごとに分けて返す', () => {
    const out = [
      'origin\thttps://example.com/repo.git (fetch)',
      'origin\thttps://example.com/repo.git (push)',
      'backup\thttps://backup.example.com/repo.git (fetch)',
      'backup\thttps://backup.example.com/repo.git (push)',
    ].join('\n');
    expect(parseRemotesOutput(out)).toEqual([
      { name: 'origin', fetchUrl: 'https://example.com/repo.git', pushUrl: 'https://example.com/repo.git' },
      { name: 'backup', fetchUrl: 'https://backup.example.com/repo.git', pushUrl: 'https://backup.example.com/repo.git' },
    ]);
  });
});

describe('parseFollowLog', () => {
  // `git log --follow --name-status --pretty=format:<US 区切り> -- <path>` の実出力
  // (隔離環境で 1 回リネームを挟んだフィクスチャに対して実測・突合済み)。
  it('リネームを 1 回挟んだ履歴で、各コミット時点の path/origPath を正しく割り当てる', () => {
    const out = [
      prettyLine({ hash: 'b1c396d0', parents: '335b2da7', subject: 'modify new.txt', refs: 'HEAD -> main' }) +
        '\nM\tnew.txt',
      prettyLine({ hash: '335b2da7', parents: 'e46902f4', subject: 'rename old.txt to new.txt' }) +
        '\nR100\told.txt\tnew.txt',
      prettyLine({ hash: 'e46902f4', parents: '4bd0893b', subject: 'modify old.txt' }) + '\nM\told.txt',
      prettyLine({ hash: '4bd0893b', parents: '', subject: 'add old.txt' }) + '\nA\told.txt',
    ].join('\n\n');

    const entries = parseFollowLog(out);

    expect(entries.map((e) => ({ hash: e.hash, subject: e.subject, path: e.path, origPath: e.origPath }))).toEqual([
      { hash: 'b1c396d0', subject: 'modify new.txt', path: 'new.txt', origPath: null },
      { hash: '335b2da7', subject: 'rename old.txt to new.txt', path: 'new.txt', origPath: 'old.txt' },
      { hash: 'e46902f4', subject: 'modify old.txt', path: 'old.txt', origPath: null },
      { hash: '4bd0893b', subject: 'add old.txt', path: 'old.txt', origPath: null },
    ]);
  });

  it('コピー (C) もリネーム同様 origPath に旧パスを設定する', () => {
    const out = prettyLine({ hash: 'aaa1111', parents: 'bbb2222', subject: 'copy config' }) + '\nC100\tbase.yml\tcopy.yml';
    expect(parseFollowLog(out)).toEqual([
      expect.objectContaining({ hash: 'aaa1111', path: 'copy.yml', origPath: 'base.yml' }),
    ]);
  });

  it('name-status 行が無いコミット (既定 no -m のマージコミット等) は除外する', () => {
    const out = [
      prettyLine({ hash: 'ccc3333', parents: 'ddd4444 eee5555', subject: 'Merge branch x' }), // name-status 行なし
      prettyLine({ hash: 'ddd4444', parents: 'fff6666', subject: 'normal commit' }) + '\nM\tfile.txt',
    ].join('\n\n');
    expect(parseFollowLog(out).map((e) => e.hash)).toEqual(['ddd4444']);
  });

  it('日本語ファイル名を core.quotepath=false 前提でそのまま通す (quote 無しのため unquoteGitPath は恒等)', () => {
    const out = prettyLine({ hash: 'fff7777', parents: '', subject: 'add japanese file' }) + '\nA\t日本語.txt';
    expect(parseFollowLog(out)).toEqual([expect.objectContaining({ path: '日本語.txt', origPath: null })]);
  });

  it('空文字列 (該当パスの履歴なし) は空配列を返す', () => {
    expect(parseFollowLog('')).toEqual([]);
  });
});

describe('parseBlamePorcelain', () => {
  // 以下のフィクスチャは全て、隔離環境で実 git (`git blame --porcelain`) を実行して観察した
  // 生出力をそのまま書き写したもの(実装を先に書いてから期待値を合わせたのではなく、実 git の
  // 出力を先に確認してからテストを書いた — 2.4 の教訓「期待値は実装の自己言及であってはならない」
  // に従う)。

  it('複数コミット・非連続な同一コミット再出現でメタデータが省略される場合も author/hash を正しく復元する', () => {
    // 実 git 観察: line1=Alice(初回コミット), line2=Bob(2 コミット目で変更+追記), line3=Alice
    // (line1 と非連続な別グループだが同じコミット — メタデータは省略される), line4=未コミット
    // (hash 全 0 の擬似コミット `Not Committed Yet`)。
    const text = [
      '5992c95113b8a55b980ea80791b18a96f2bd6d07 1 1 1',
      'author Alice',
      'author-mail <a@example.com>',
      'author-time 1784754784',
      'author-tz +0900',
      'committer Alice',
      'committer-mail <a@example.com>',
      'committer-time 1784754784',
      'committer-tz +0900',
      'summary first commit',
      'boundary',
      'filename f.txt',
      '\tline1',
      '0e67eec6f226627c5e7d9aa942af2437f1866cf2 2 2 1',
      'author Bob',
      'author-mail <b@example.com>',
      'author-time 1784754790',
      'author-tz +0900',
      'committer Bob',
      'committer-mail <b@example.com>',
      'committer-time 1784754790',
      'committer-tz +0900',
      'summary second commit: change line2, add line4',
      'previous 5992c95113b8a55b980ea80791b18a96f2bd6d07 f.txt',
      'filename f.txt',
      '\tline2-CHANGED',
      '5992c95113b8a55b980ea80791b18a96f2bd6d07 3 3 1', // Alice 再出現・メタデータ省略
      '\tline3',
      '0000000000000000000000000000000000000000 4 4 1',
      'author Not Committed Yet',
      'author-mail <not.committed.yet>',
      'author-time 1784754796',
      'author-tz +0900',
      'committer Not Committed Yet',
      'committer-mail <not.committed.yet>',
      'committer-time 1784754796',
      'committer-tz +0900',
      'summary Version of f.txt from f.txt',
      'previous 0e67eec6f226627c5e7d9aa942af2437f1866cf2 f.txt',
      'filename f.txt',
      '\tline4-uncommitted',
    ].join('\n') + '\n';

    const lines = parseBlamePorcelain(text);

    expect(lines).toEqual([
      {
        hash: '5992c95113b8a55b980ea80791b18a96f2bd6d07',
        author: 'Alice',
        authorTime: 1784754784,
        summary: 'first commit',
        path: 'f.txt',
        origLine: 1,
        line: 1,
        content: 'line1',
      },
      {
        hash: '0e67eec6f226627c5e7d9aa942af2437f1866cf2',
        author: 'Bob',
        authorTime: 1784754790,
        summary: 'second commit: change line2, add line4',
        path: 'f.txt',
        origLine: 2,
        line: 2,
        content: 'line2-CHANGED',
      },
      {
        // 非連続な再出現。メタデータ省略後も dedup キャッシュから正しく復元される。
        hash: '5992c95113b8a55b980ea80791b18a96f2bd6d07',
        author: 'Alice',
        authorTime: 1784754784,
        summary: 'first commit',
        path: 'f.txt',
        origLine: 3,
        line: 3,
        content: 'line3',
      },
      {
        hash: '0000000000000000000000000000000000000000',
        author: 'Not Committed Yet',
        authorTime: 1784754796,
        summary: 'Version of f.txt from f.txt',
        path: 'f.txt',
        origLine: 4,
        line: 4,
        content: 'line4-uncommitted',
      },
    ]);
  });

  it('末尾改行なし・空行を含むファイルで行内容を正しく分離する', () => {
    // 実 git 観察: 3 行連続の同一コミット(グループサイズ 3)。2・3 行目はヘッダーの
    // 数値フィールドが 2 個のみ(グループサイズ省略)。空行は `\t` 直後に何も続かない。
    // ファイル自体は末尾改行なしだが、blame 自身の出力は内容行も含め常に `\n` 終端になる。
    const text = [
      '4e93b42304db834f201acddc113b84fe0f820808 1 1 3',
      'author Alice',
      'author-mail <a@example.com>',
      'author-time 1784754826',
      'author-tz +0900',
      'committer Alice',
      'committer-mail <a@example.com>',
      'committer-time 1784754826',
      'committer-tz +0900',
      'summary add f2 with blank line and no eol',
      'filename f2.txt',
      '\tline1',
      '4e93b42304db834f201acddc113b84fe0f820808 2 2',
      '\t',
      '4e93b42304db834f201acddc113b84fe0f820808 3 3',
      '\tline3-no-eol',
    ].join('\n') + '\n';

    const lines = parseBlamePorcelain(text);

    expect(lines.map((l) => l.content)).toEqual(['line1', '', 'line3-no-eol']);
    expect(lines.every((l) => l.hash === '4e93b42304db834f201acddc113b84fe0f820808')).toBe(true);
    expect(lines.map((l) => l.line)).toEqual([1, 2, 3]);
  });

  it('リネームを跨いだ行で、コミットごとの当時のファイルパス (filename) を保持する', () => {
    // 実 git 観察 (git mv old.txt new.txt を挟んだ 3 コミット): line1/3 は rename 前の
    // old.txt 時点のコミット (filename: old.txt)、line2/4 は rename 後の new.txt 時点の
    // コミット (filename: new.txt, previous も new.txt — rename 自体は 1 つ前のコミットで
        // 既に完了しているため)。
    const text = [
      '56131752e70926d3d3aef473f38460bdf8ae1632 1 1 1',
      'author Alice',
      'author-mail <a@example.com>',
      'author-time 1784754887',
      'author-tz +0900',
      'committer Alice',
      'committer-mail <a@example.com>',
      'committer-time 1784754887',
      'committer-tz +0900',
      'summary c1 add old.txt',
      'boundary',
      'filename old.txt',
      '\tr1',
      'c7f4d5dac2319abfd68a8498050eac712be5e74d 2 2 1',
      'author Bob',
      'author-mail <b@example.com>',
      'author-time 1784754888',
      'author-tz +0900',
      'committer Bob',
      'committer-mail <b@example.com>',
      'committer-time 1784754888',
      'committer-tz +0900',
      'summary c3 modify after rename',
      'previous 9b97c690643cb6d0a216e44230961389c766e1b9 new.txt',
      'filename new.txt',
      '\tr2-mod',
      '56131752e70926d3d3aef473f38460bdf8ae1632 3 3 1',
      '\tr3',
      'c7f4d5dac2319abfd68a8498050eac712be5e74d 4 4 1',
      '\tr4',
    ].join('\n') + '\n';

    const lines = parseBlamePorcelain(text);

    expect(lines.map((l) => ({ hash: l.hash, path: l.path, content: l.content }))).toEqual([
      { hash: '56131752e70926d3d3aef473f38460bdf8ae1632', path: 'old.txt', content: 'r1' },
      { hash: 'c7f4d5dac2319abfd68a8498050eac712be5e74d', path: 'new.txt', content: 'r2-mod' },
      { hash: '56131752e70926d3d3aef473f38460bdf8ae1632', path: 'old.txt', content: 'r3' },
      { hash: 'c7f4d5dac2319abfd68a8498050eac712be5e74d', path: 'new.txt', content: 'r4' },
    ]);
  });

  it('空文字列 (0 バイトファイル) は空配列を返す', () => {
    expect(parseBlamePorcelain('')).toEqual([]);
  });
});

describe('decodeBlameContent', () => {
  const HASH = 'a'.repeat(40);

  /**
   * `git blame --porcelain` の生バイト列を latin1 文字列として組み立てるテスト用ヘルパー。
   * メタデータ(author 名・summary 等)は常に UTF-8、内容行 (contentBytes) は任意のバイト列
   * (Shift_JIS 等) を渡せる — 実 git が「メタデータは UTF-8 再エンコード、内容行はファイルの
   * 生バイトそのまま」で出力することを実測確認済み(git.ts の parseBlamePorcelain コメント参照)。
   */
  function porcelainLatin1(opts: {
    author: string;
    summary: string;
    fileName: string;
    contentLines: Buffer[]; // 各行の内容(生バイト、'\n' は含まない)
  }): string {
    const meta = Buffer.from(
      [
        `author ${opts.author}`,
        'author-mail <a@example.com>',
        'author-time 1000000000',
        'author-tz +0900',
        `committer ${opts.author}`,
        'committer-mail <a@example.com>',
        'committer-time 1000000000',
        'committer-tz +0900',
        `summary ${opts.summary}`,
        'boundary',
        `filename ${opts.fileName}`,
        '',
      ].join('\n'),
      'utf8',
    );
    const parts: Buffer[] = [];
    opts.contentLines.forEach((contentBuf, idx) => {
      const n = idx + 1;
      const header = Buffer.from(
        `${HASH} ${n} ${n}${idx === 0 ? ` ${opts.contentLines.length}` : ''}\n`,
        'utf8',
      );
      parts.push(header);
      if (idx === 0) parts.push(meta);
      parts.push(Buffer.from('\t', 'utf8'), contentBuf, Buffer.from('\n', 'utf8'));
    });
    return Buffer.concat(parts).toString('latin1');
  }

  it('UTF-8 日本語ファイルで author・summary・行内容が文字化けせずデコードされる', () => {
    const text = porcelainLatin1({
      author: '太郎',
      summary: '日本語コミット',
      fileName: 'jp.txt',
      contentLines: [Buffer.from('こんにちは', 'utf8'), Buffer.from('世界', 'utf8')],
    });
    const raw = parseBlamePorcelain(text);
    expect(raw[0]).toMatchObject({ author: '太郎', summary: '日本語コミット' });

    const result = decodeBlameContent(raw);

    expect(result.binary).toBe(false);
    expect(result.encoding).toBe('utf-8');
    expect(result.lines.map((l) => l.content)).toEqual(['こんにちは', '世界']);
  });

  it('Shift_JIS ファイルで行内容が文字化けせずデコードされる(メタデータは UTF-8 のまま)', () => {
    // jschardet は極端に短いサンプルだと Shift_JIS を誤検出する(実測済み。files.ts と共通の
    // 検出器のため、これはこの機能固有の欠陥ではなくアプリ横断の既知特性)。実利用に近い
    // 長さの文章を使い、検出confidenceを確保する。
    const line1 = 'これはテスト用の日本語のテキストです。文字コードの判定精度を確認するために十分な長さの文章を用意しています。';
    const line2 = '二行目もそれなりの長さの日本語文章にしておきます。これでエンコーディング判定の信頼度が上がるはずです。';
    const text = porcelainLatin1({
      author: '太郎',
      summary: 'add shift_jis file',
      fileName: 'sjis.txt',
      contentLines: [iconv.encode(line1, 'shift_jis'), iconv.encode(line2, 'shift_jis')],
    });
    const raw = parseBlamePorcelain(text);
    // メタデータは常に UTF-8 (git 自身の出力仕様) — Shift_JIS 化けの影響を受けない。
    expect(raw[0]).toMatchObject({ author: '太郎', summary: 'add shift_jis file' });

    const result = decodeBlameContent(raw);

    expect(result.binary).toBe(false);
    expect(result.encoding).toBe('shift_jis');
    expect(result.lines.map((l) => l.content)).toEqual([line1, line2]);
  });

  it('バイナリファイル (NUL を含む) は binary:true・lines 空を返す', () => {
    const text = porcelainLatin1({
      author: 'Alice',
      summary: 'add binary',
      fileName: 'bin.dat',
      contentLines: [Buffer.from([0x00, 0x01, 0x02, 0x03])],
    });
    const raw = parseBlamePorcelain(text);

    const result = decodeBlameContent(raw);

    expect(result).toEqual({ lines: [], encoding: null, binary: true, tooLarge: false, notFound: false });
  });

  it('空ファイル (rawLines 0 件) は utf-8 固定・binary:false・lines 空を返す', () => {
    expect(decodeBlameContent([])).toEqual({
      lines: [],
      encoding: 'utf-8',
      binary: false,
      tooLarge: false,
      notFound: false,
    });
  });

  it('MAX_FILE_SIZE を超えるファイルは tooLarge:true・lines 空を返す(6.5R R-3)', () => {
    // files.ts の readFileContent が tooLarge:true を返すのと同じ閾値(2MB)。エディターで
    // 開けないファイルを blame では丸ごと読めてしまう非対称を閉じる。
    const bigLine = 'x'.repeat(3 * 1024 * 1024); // 3MB > MAX_FILE_SIZE(2MB)
    const raw: RawBlameLine[] = [
      { hash: 'c'.repeat(40), origLine: 1, line: 1, content: bigLine, author: 'Alice', authorTime: 1, summary: 's', path: 'big.txt' },
    ];

    const result = decodeBlameContent(raw);

    expect(result).toEqual({ lines: [], encoding: null, binary: false, tooLarge: true, notFound: false });
  });

  it('1 行目が純 ASCII でも、ファイル全体からエンコーディングを検出する(6.5R T-1: 1行目だけを見る変異を殺す)', () => {
    // 1 行目だけを見て検出する実装(変異)だと、1 行目が ASCII のため utf-8 と誤判定され、
    // 2 行目以降の Shift_JIS バイトがそのまま utf-8 デコードされて文字化けする。
    const line1 = 'start';
    const line2 = 'これはテスト用の日本語のテキストです。文字コードの判定精度を確認するために十分な長さの文章を用意しています。';
    const line3 = '二行目もそれなりの長さの日本語文章にしておきます。これでエンコーディング判定の信頼度が上がるはずです。';
    const text = porcelainLatin1({
      author: 'Alice',
      summary: 'ascii first line then shift_jis',
      fileName: 'mixed.txt',
      contentLines: [Buffer.from(line1, 'utf8'), iconv.encode(line2, 'shift_jis'), iconv.encode(line3, 'shift_jis')],
    });
    const raw = parseBlamePorcelain(text);

    const result = decodeBlameContent(raw);

    expect(result.encoding).toBe('shift_jis');
    expect(result.lines.map((l) => l.content)).toEqual([line1, line2, line3]);
  });

  it('BOM 付き UTF-8 ファイルは 1 行目の内容から BOM を除いてデコードする(6.5R T-1)', () => {
    // decodeBlameContent は BOM を自前で切り落とさず iconv-lite の decode() に委ねる(BOM 付き
    // バイト列を渡せば自動的に除去されることを実測確認済み — 手動の bomLen 計算は死んだ分岐
    // だったため撤去した。詳細は decodeBlameContent 本体のコメント参照)。
    const text = porcelainLatin1({
      author: 'Alice',
      summary: 'add bom file',
      fileName: 'bom.txt',
      contentLines: [
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOMline1', 'utf8')]),
        Buffer.from('BOMline2', 'utf8'),
      ],
    });
    const raw = parseBlamePorcelain(text);

    const result = decodeBlameContent(raw);

    expect(result.encoding).toBe('utf-8');
    // BOM バイトは content に残らない。BOM が残っていれば 1 行目の先頭に U+FEFF が混入し、
    // この等価比較が失敗する。
    expect(result.lines.map((l) => l.content)).toEqual(['BOMline1', 'BOMline2']);
  });

  /**
   * 実 git のバイト単位の行区切りを模して `git blame --porcelain` の porcelain グループを
   * 合成するテスト用ヘルパー(6.5R R-1)。`utf16le` エンコードしたテキストを実際に生の
   * `0x0A` バイトで区切ることで、UTF-16LE の改行(2 バイト `0A 00`)を跨いだときに
   * git 自身が報告する「行」の構造(2 行目以降が 1 バイトずれる/末尾に phantom 行が
   * 付く)を、実装をなぞらず独立に再現する。
   */
  function splitByRawNewlineByte(buf: Buffer): Buffer[] {
    const segments: Buffer[] = [];
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        segments.push(buf.subarray(start, i));
        start = i + 1;
      }
    }
    segments.push(buf.subarray(start));
    return segments;
  }

  function utf16leRawLines(text: string, fileName: string): RawBlameLine[] {
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(text, 'utf16le');
    const segments = splitByRawNewlineByte(body);
    segments[0] = Buffer.concat([bom, segments[0]]);
    const HASH = 'd'.repeat(40);
    return segments.map((seg, idx) => ({
      hash: HASH,
      origLine: idx + 1,
      line: idx + 1,
      content: seg.toString('latin1'),
      author: 'Alice',
      authorTime: 1000000000,
      summary: 'add utf16le file',
      path: fileName,
    }));
  }

  it('UTF-16LE ファイル(ASCII 相当の内容)は行区切りのズレを復元して文字化けせず表示できる(6.5R R-1)', () => {
    // 実 git 観察: この内容 (BOM 付き UTF-16LE, 4 行) で git blame --porcelain は 5 グループを
    // 報告する (末尾に改行由来の空の phantom 行が付く)。行ごと個別デコードだと 2 行目以降が
    // 1 バイトずつずれて文字化けするが、全体再構築 + 一括デコード + 再分割で正しく復元できる。
    const raw = utf16leRawLines('alpha\nbravo\ncharlie\ndelta\n', 'u16le.txt');
    expect(raw).toHaveLength(5); // 実 git の phantom 行を含む観察どおりの件数

    const result = decodeBlameContent(raw);

    expect(result.binary).toBe(false);
    expect(result.encoding).toBe('utf-16le');
    expect(result.lines.map((l) => l.content)).toEqual(['alpha', 'bravo', 'charlie', 'delta', '']);
  });

  it('UTF-16LE ファイルで非改行コードポイントの下位バイトが 0x0A と一致すると整合性検証に失敗し binary:true になる(6.5R R-1)', () => {
    // U+300A (『》の片割れ』) は UTF-16LE で下位バイトが 0x0A になるため、git 自身がこの
    // 文字の途中を改行と誤認し、実際の行数 (4 行 + phantom 1 行 = 5) より多い 6 グループを
    // 報告する(実 git で確認済み)。この場合は行の対応関係が失われているため復元を諦め、
    // 安全側で binary:true (表示できません) にする。
    const raw = utf16leRawLines('あいうえお\n《かぎかっこ》を含む行\nかきくけこ\nさしすせそ\n', 'u16le_jp.txt');
    expect(raw.length).toBeGreaterThan(5); // 真の行数(4 行 + phantom 1 行)より多い

    const result = decodeBlameContent(raw);

    expect(result.binary).toBe(true);
    expect(result.lines).toEqual([]);
  });
});

describe('parseBlamePorcelain (6.5R 追加修正: SHA-256 / origLine と line の乖離)', () => {
  it('64 桁ハッシュ (SHA-256 リポジトリー) を正しく解析する(6.5R R-2)', () => {
    // 実 git 観察: `git init --object-format=sha256` のリポジトリーでは blame のハッシュが
    // 64 桁になる。40 桁固定の旧実装ではこの行が全て「想定外の行」として無言棄却され、
    // 中身のあるファイルが空ファイルと区別できなくなっていた。
    const hash64 = '51810ff7b2052fcf1c9b56389b8201e9d8abc5bb2052bf7713e9d5a91fd390eb';
    expect(hash64).toHaveLength(64);
    const text = [
      `${hash64} 1 1 3`,
      'author Alice',
      'author-mail <a@example.com>',
      'author-time 1784759158',
      'author-tz +0900',
      'committer Alice',
      'committer-mail <a@example.com>',
      'committer-time 1784759158',
      'committer-tz +0900',
      'summary sha256 commit',
      'boundary',
      'filename s.txt',
      '\tp1',
      `${hash64} 2 2`,
      '\tp2',
      `${hash64} 3 3`,
      '\tp3',
    ].join('\n') + '\n';

    const lines = parseBlamePorcelain(text);

    expect(lines.map((l) => ({ hash: l.hash, content: l.content }))).toEqual([
      { hash: hash64, content: 'p1' },
      { hash: hash64, content: 'p2' },
      { hash: hash64, content: 'p3' },
    ]);
  });

  it('解析できない行があると「空/行欠落」を装わずエラーにする(6.5R R-2: !m の黙殺対策)', () => {
    // ハッシュが短すぎる(規約外)行を 1 件混入させる。旧実装はこれを無言で読み飛ばし、
    // 中身のあるファイルが空配列(=一見正常な空ファイル)を装ってしまっていた。
    const text = [
      'deadbeef 1 1 1', // 8 桁だけ (40 未満) — ホワイトリスト外
      'author Alice',
      'author-time 1000000000',
      'summary bogus',
      'filename bogus.txt',
      '\tsome content',
    ].join('\n') + '\n';

    expect(() => parseBlamePorcelain(text)).toThrow();
  });

  it('先頭に行を挿入した履歴で origLine (導入時の行番号) と line (現版での行番号) が乖離する', () => {
    // 実 git 観察: 3 行のファイルに後から先頭へ 4 行挿入すると、元の 1 行目 (x1) は
    // origLine=1 (Alice のコミット時点の行番号) のまま line=5 (現版での行番号) になる。
    const text = [
      '76a0a3b0f41e5f15966323d4ced2c54904cac9ca 1 1 4',
      'author Bob',
      'author-mail <b@example.com>',
      'author-time 1784759149',
      'author-tz +0900',
      'committer Bob',
      'committer-mail <b@example.com>',
      'committer-time 1784759149',
      'committer-tz +0900',
      'summary c2 insert 4 lines at top',
      'previous bdb05bd8bbf4f9a3af0c7f5835d68df705019112 m.txt',
      'filename m.txt',
      '\ty1',
      '76a0a3b0f41e5f15966323d4ced2c54904cac9ca 2 2',
      '\ty2',
      '76a0a3b0f41e5f15966323d4ced2c54904cac9ca 3 3',
      '\ty3',
      '76a0a3b0f41e5f15966323d4ced2c54904cac9ca 4 4',
      '\ty4',
      'bdb05bd8bbf4f9a3af0c7f5835d68df705019112 1 5 3',
      'author Alice',
      'author-mail <a@example.com>',
      'author-time 1784759149',
      'author-tz +0900',
      'committer Alice',
      'committer-mail <a@example.com>',
      'committer-time 1784759149',
      'committer-tz +0900',
      'summary c1 initial 3 lines',
      'boundary',
      'filename m.txt',
      '\tx1',
      'bdb05bd8bbf4f9a3af0c7f5835d68df705019112 2 6',
      '\tx2',
      'bdb05bd8bbf4f9a3af0c7f5835d68df705019112 3 7',
      '\tx3',
    ].join('\n') + '\n';

    const lines = parseBlamePorcelain(text);

    expect(lines.map((l) => ({ origLine: l.origLine, line: l.line, content: l.content }))).toEqual([
      { origLine: 1, line: 1, content: 'y1' },
      { origLine: 2, line: 2, content: 'y2' },
      { origLine: 3, line: 3, content: 'y3' },
      { origLine: 4, line: 4, content: 'y4' },
      { origLine: 1, line: 5, content: 'x1' }, // ← origLine と line が乖離する行
      { origLine: 2, line: 6, content: 'x2' },
      { origLine: 3, line: 7, content: 'x3' },
    ]);
    // 全フィクスチャで両者が同値だと、入れ替えても検出できない変異が残る(6.5R T-1 指摘)。
    expect(lines.some((l) => l.origLine !== l.line)).toBe(true);
  });
});

describe('isBlameNoSuchPathError (6.5R FYI F-3 の修正 + F-4 の純関数化)', () => {
  // 全ケースの文言は隔離環境で runGitInput を直接呼び、e.message の実物を確認したもの
  // (server/git.ts の isBlameNoSuchPathError コメント参照)。

  it('rev 省略時の「未追跡ファイル」文言(単引用符あり)を no such path と判定する', () => {
    expect(isBlameNoSuchPathError("fatal: no such path 'brandnew.txt' in HEAD")).toBe(true);
  });

  it('rev 指定時の「その版にまだ存在しないパス」文言(単引用符なし)も no such path と判定する', () => {
    expect(
      isBlameNoSuchPathError(
        'fatal: no such path newfile.txt in 292c04de2764d9825656bb2af565e26c12c93292',
      ),
    ).toBe(true);
  });

  it('存在しない rev (bad object) は no such path と判定しない(敵対的入力の明示エラーを維持)', () => {
    expect(
      isBlameNoSuchPathError('fatal: bad object deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'),
    ).toBe(false);
  });

  it('worktree から削除された tracked ファイル (Cannot lstat) は no such path と判定しない', () => {
    expect(
      isBlameNoSuchPathError("fatal: Cannot lstat 'plain.txt': No such file or directory"),
    ).toBe(false);
  });

  it('ファイル名自体に "no such path" を含む場合でも誤って一致しない(6.5R FYI F-3 の再現・回帰防止)', () => {
    // 旧実装 (String(e).includes('no such path')) だと、この Cannot lstat メッセージも
    // 「no such path」という部分文字列を含む(パス名がたまたま "no such path.txt" のため)ため
    // 誤って notFound 扱いになり、本来 throw すべき失敗が握り潰されていた。
    const message = "fatal: Cannot lstat 'no such path.txt': No such file or directory";
    expect(message.includes('no such path')).toBe(true); // 旧実装なら誤検出する入力であることの確認
    expect(isBlameNoSuchPathError(message)).toBe(false); // 新実装は先頭アンカーで正しく除外する
  });
});

describe('parseUpstreamTrack', () => {
  it('空文字列は同期済み (ahead 0, behind 0, gone false) を返す', () => {
    expect(parseUpstreamTrack('')).toEqual({ ahead: 0, behind: 0, gone: false });
  });

  it('ahead N のみ', () => {
    expect(parseUpstreamTrack('ahead 3')).toEqual({ ahead: 3, behind: 0, gone: false });
  });

  it('behind N のみ', () => {
    expect(parseUpstreamTrack('behind 2')).toEqual({ ahead: 0, behind: 2, gone: false });
  });

  it('ahead N, behind M の両方', () => {
    expect(parseUpstreamTrack('ahead 1, behind 2')).toEqual({ ahead: 1, behind: 2, gone: false });
  });

  it('gone は ahead/behind を null にして gone:true を返す', () => {
    expect(parseUpstreamTrack('gone')).toEqual({ ahead: null, behind: null, gone: true });
  });

  it('未知の文字列は 0 に倒さず ahead/behind を null にする(バッジが嘘をつかないため)', () => {
    expect(parseUpstreamTrack('some unexpected format')).toEqual({ ahead: null, behind: null, gone: false });
  });
});

describe('qualifyRef', () => {
  it('refs/ で始まる値はそのまま返す', () => {
    expect(qualifyRef('refs/heads/main')).toBe('refs/heads/main');
  });

  it('refs/ で始まらない値には refs/heads/ を前置する', () => {
    expect(qualifyRef('main')).toBe('refs/heads/main');
  });

  it('空文字列は空文字列のまま返す', () => {
    expect(qualifyRef('')).toBe('');
  });
});

describe('parseBranchLines', () => {
  // 実 git (vt/ff-01/w1 — Git タブ upstream 連携 F1〜F3 検証用フィクスチャ、
  // vt/ff-01/make-fixture.sh で再生成可) に対して実際に
  // `git for-each-ref --format=<US 区切り 13 アトム> refs/heads refs/remotes` を実行して観察した
  // 生出力からの抜粋(期待値を先に決めてから実装したのではなく、実 git の出力を先に確認してから
  // 書き写した — 2.4 の教訓「期待値は実装の自己言及であってはならない」に従う。worktreepath の
  // 絶対パスのみ可読性のため短縮している)。フィールド順: refname, name, hash, head, worktreePath,
  // symref, upstream:short, upstream, upstream:remotename, upstream:remoteref,
  // upstream:track(nobracket), push:remotename, push。
  const realRows: string[][] = [
    ['refs/heads/-dash', '-dash', '00b822f', ' ', '', '', '', '', '', '', '', '', ''],
    [
      'refs/heads/ahead-only', 'ahead-only', '5e6ce59', ' ', '', '',
      'origin/ahead-only', 'refs/remotes/origin/ahead-only', 'origin', 'refs/heads/ahead-only',
      'ahead 2', 'origin', 'refs/remotes/origin/ahead-only',
    ],
    [
      'refs/heads/diverged', 'diverged', 'a08f803', ' ', '', '',
      'origin/diverged', 'refs/remotes/origin/diverged', 'origin', 'refs/heads/diverged',
      'ahead 1, behind 1', 'origin', 'refs/remotes/origin/diverged',
    ],
    [
      // upstream:remotename が '.' (同一リポジトリー内のローカルブランチを追跡)。
      'refs/heads/dot-track', 'dot-track', '00b822f', ' ', '', '',
      'main', 'refs/heads/main', '.', 'refs/heads/main', '', '.', '',
    ],
    [
      // 名前不一致・非三角: push:remotename は upstream:remotename と一致するが push は空。
      'refs/heads/feat/TICKET-001-ブランチ機能の拡張', 'feat/TICKET-001-ブランチ機能の拡張', '736cbe0', ' ', '', '',
      'origin/feat/TICKET-001', 'refs/remotes/origin/feat/TICKET-001', 'origin', 'refs/heads/feat/TICKET-001',
      '', 'origin', '',
    ],
    [
      // upstream が削除された (gone)。push:remotename/push はブランチ名一致のため非空のまま。
      'refs/heads/gone-up', 'gone-up', '00b822f', ' ', '', '',
      'origin/gone-up', 'refs/remotes/origin/gone-up', 'origin', 'refs/heads/gone-up',
      'gone', 'origin', 'refs/remotes/origin/gone-up',
    ],
    [
      'refs/heads/main', 'main', '00b822f', ' ', '', '',
      'origin/main', 'refs/remotes/origin/main', 'origin', 'refs/heads/main',
      '', 'origin', 'refs/remotes/origin/main',
    ],
    ['refs/heads/no-upstream', 'no-upstream', '0f80b81', ' ', '', '', '', '', '', '', '', '', ''],
    ['refs/heads/pct%name', 'pct%name', '00b822f', ' ', '', '', '', '', '', '', '', '', ''],
    [
      // 三角ワークフロー: push:remotename ('upstream') が upstream:remotename ('origin') と異なる。
      // このフィクスチャ採取時点で w1 の HEAD (%(HEAD)='*') もこのブランチだった。
      'refs/heads/tri', 'tri', '00b822f', '*', 'C:/repo/w1', '',
      'origin/tri', 'refs/remotes/origin/tri', 'origin', 'refs/heads/tri',
      '', 'upstream', '',
    ],
    [
      // リンク worktree (w2) にチェックアウト中 — worktreePath が非空・upstream 系は全て空。
      'refs/heads/wt-feature', 'wt-feature', '00b822f', ' ', 'C:/repo/w2', '', '', '', '', '', '', '', '',
    ],
    [
      // symref が非空。%(refname:short) は 'origin/HEAD' ではなく 'origin' に短縮される
      // (name.endsWith('/HEAD') では判定できないことの実測)。
      'refs/remotes/origin/HEAD', 'origin', '00b822f', ' ', '', 'refs/remotes/origin/main', '', '', '', '', '', '', '',
    ],
    ['refs/remotes/origin/main', 'origin/main', '00b822f', ' ', '', '', '', '', '', '', '', '', ''],
  ];
  const out = realRows.map((f) => f.join(US)).join('\n');
  const result = parseBranchLines(out);

  it('symref 非空の行 (refs/remotes/origin/HEAD) を落とし、残り 12 件を返す', () => {
    expect(result).toHaveLength(12);
    expect(result.some((b) => b.name === 'origin')).toBe(false);
  });

  it('detached HEAD の擬似行 (refname が refs/heads/ / refs/remotes/ どちらでも始まらない) を構造的フィルターで落とす', () => {
    // for-each-ref はパターンに一致する実在の ref しか列挙しないため実際には現れないはずだが、
    // 旧 `git branch --format` 由来の擬似行 (`(HEAD detached at 1a2b3c)`) に対するパーサー自体の
    // 堅牢性として、合成した行で検証する。
    const line = [
      '(HEAD detached at 1a2b3c4)', '(HEAD detached at 1a2b3c4)', '1a2b3c4', '*', '', '', '', '', '', '', '', '', '',
    ].join(US);
    expect(parseBranchLines(line)).toEqual([]);
  });

  it('先頭が - のブランチ名も upstream 無しのときは全フィールド null で保持する', () => {
    expect(result.find((b) => b.name === '-dash')).toEqual({
      name: '-dash',
      hash: '00b822f',
      current: false,
      remote: false,
      worktreePath: null,
      upstream: null,
      upstreamFullRef: null,
      upstreamRemote: null,
      upstreamRemoteRef: null,
      ahead: 0,
      behind: 0,
      upstreamGone: false,
      pushRemote: null,
      pushRef: null,
    });
  });

  it('ahead のみの track を ahead/behind に正しく反映する', () => {
    expect(result.find((b) => b.name === 'ahead-only')).toMatchObject({ ahead: 2, behind: 0, upstreamGone: false });
  });

  it('ahead と behind 両方の track を正しく反映する', () => {
    expect(result.find((b) => b.name === 'diverged')).toMatchObject({ ahead: 1, behind: 1, upstreamGone: false });
  });

  it('upstream:remotename が "." (ローカル追跡) のときもそのまま保持する (qualifyRef 等の解釈はここでは行わない)', () => {
    expect(result.find((b) => b.name === 'dot-track')).toMatchObject({
      upstream: 'main',
      upstreamFullRef: 'refs/heads/main',
      upstreamRemote: '.',
      upstreamRemoteRef: 'refs/heads/main',
      pushRemote: '.',
      pushRef: null,
      ahead: 0,
      behind: 0,
    });
  });

  it('日本語ブランチ名・push:remotename 一致 / push 空 (名前不一致・非三角) を正しく読み取る', () => {
    expect(result.find((b) => b.name === 'feat/TICKET-001-ブランチ機能の拡張')).toMatchObject({
      upstream: 'origin/feat/TICKET-001',
      upstreamFullRef: 'refs/remotes/origin/feat/TICKET-001',
      upstreamRemote: 'origin',
      upstreamRemoteRef: 'refs/heads/feat/TICKET-001',
      pushRemote: 'origin',
      pushRef: null,
    });
  });

  it('gone なブランチは ahead/behind が null, upstreamGone が true', () => {
    expect(result.find((b) => b.name === 'gone-up')).toMatchObject({
      ahead: null,
      behind: null,
      upstreamGone: true,
      pushRef: 'refs/remotes/origin/gone-up',
    });
  });

  it('% を含むブランチ名も name としてそのまま保持する (US 区切りのため % は特別扱いされない)', () => {
    expect(result.find((b) => b.name === 'pct%name')).toBeTruthy();
  });

  it('三角ワークフロー (push:remotename が upstream:remotename と異なる) の生値もそのまま保持する', () => {
    expect(result.find((b) => b.name === 'tri')).toMatchObject({
      current: true,
      worktreePath: 'C:/repo/w1',
      upstreamRemote: 'origin',
      upstreamRemoteRef: 'refs/heads/tri',
      pushRemote: 'upstream',
      pushRef: null,
    });
  });

  it('リンク worktree にチェックアウト中のブランチは worktreePath を持つ', () => {
    expect(result.find((b) => b.name === 'wt-feature')).toMatchObject({
      current: false,
      worktreePath: 'C:/repo/w2',
    });
  });

  it('refs/remotes 配下は remote:true になる', () => {
    expect(result.find((b) => b.name === 'origin/main')).toMatchObject({ remote: true, current: false });
  });
});

describe('resolveExplicitPushRefspec', () => {
  // vt/ff-01/w1 (実 git) で実測した 5 パターン (名前不一致・非三角 / 三角 / ローカル追跡 /
  // 名前一致 / upstream 無し) を土台にする。base は「名前不一致・非三角」— 明示 refspec に
  // 解決されるべき唯一のケース。
  const base: PushResolveInput = {
    branch: 'feat/TICKET-001-desc',
    upstreamRemote: 'origin',
    upstreamRemoteRef: 'refs/heads/feat/TICKET-001',
    pushRemote: 'origin',
    pushRef: null,
    pushDefault: 'simple',
  };

  it('名前不一致・非三角 (pushRemote === upstreamRemote・pushRef 未解決) は明示 refspec を返す', () => {
    expect(resolveExplicitPushRefspec(base)).toEqual({
      remote: 'origin',
      refspec: 'HEAD:refs/heads/feat/TICKET-001',
    });
  });

  it('upstreamRemoteRef が短縮名 ("main") でも qualifyRef で refs/heads/ を前置する', () => {
    expect(resolveExplicitPushRefspec({ ...base, upstreamRemoteRef: 'main' })).toEqual({
      remote: 'origin',
      refspec: 'HEAD:refs/heads/main',
    });
  });

  it('pushDefault が既定 ("") のときも解決する', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushDefault: '' })).toEqual({
      remote: 'origin',
      refspec: 'HEAD:refs/heads/feat/TICKET-001',
    });
  });

  it('三角ワークフロー (pushRemote が upstreamRemote と異なる) は誤送信を避けて null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushRemote: 'upstream' })).toBeNull();
  });

  it('ローカル追跡 (upstreamRemote が ".") は除外して null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, upstreamRemote: '.', pushRemote: '.' })).toBeNull();
  });

  it('名前一致 (pushRef が既に非 null に解決済み) は既存コードパスに任せて null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushRef: 'refs/remotes/origin/feat/TICKET-001' })).toBeNull();
  });

  it('upstream 無し (upstreamRemoteRef が空文字) は null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, upstreamRemoteRef: '' })).toBeNull();
  });

  it('detached HEAD (branch が null) は null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, branch: null })).toBeNull();
  });

  it('pushDefault が upstream のときは三角の可能性を保守的に見て null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushDefault: 'upstream' })).toBeNull();
  });

  it('pushDefault が nothing のときは明示的な禁止設定を尊重して null を返す', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushDefault: 'nothing' })).toBeNull();
  });

  it('pushDefault が current のときも null を返す (simple 以外は既存コードパスに委ねる)', () => {
    expect(resolveExplicitPushRefspec({ ...base, pushDefault: 'current' })).toBeNull();
  });
});

// 実 git を 6〜7 回起動してリポジトリーを作る。全テストを並列に回している最中は 1 回の起動が
// 1 秒近くかかることがあり、既定の 5 秒では時間切れになった (6.4 秒)。
describe('resolveGitDir / resolveGitCommonDir', { timeout: 30_000 }, () => {
  let base: string;
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  /** git 自身の答え (git rev-parse --git-common-dir) と同じ場所を指しているか。 */
  const sameDir = (a: string, b: string) => fs.realpathSync(a) === fs.realpathSync(b);

  function makeRepo(): { main: string; linked: string } {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-commondir-'));
    const main = path.join(base, 'main');
    const linked = path.join(base, 'linked');
    fs.mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', 'test@example.invalid');
    git(main, 'config', 'user.name', 'test');
    fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
    return { main, linked };
  }

  it('main worktree は自分の .git', () => {
    const { main } = makeRepo();
    const expected = path.resolve(main, git(main, 'rev-parse', '--git-common-dir').trim());
    expect(sameDir(resolveGitCommonDir(main)!, expected)).toBe(true);
  });

  it('linked worktree は main の .git (gitdir → commondir を辿る)', () => {
    const { main, linked } = makeRepo();
    const expected = path.resolve(linked, git(linked, 'rev-parse', '--git-common-dir').trim());
    const actual = resolveGitCommonDir(linked)!;
    expect(sameDir(actual, expected)).toBe(true);
    expect(sameDir(actual, path.join(main, '.git'))).toBe(true);
  });

  it('gitdir が相対パスで書かれた linked worktree も辿れる', () => {
    const { main, linked } = makeRepo();
    // worktree.useRelativePaths 相当: .git ファイルの中身を相対パスに書き換える。
    // Windows では git がこのファイルに隠し属性を付けていて上書きできないので、消してから作る。
    const gitDir = path.join(main, '.git', 'worktrees', 'linked');
    const dotGit = path.join(linked, '.git');
    fs.rmSync(dotGit, { force: true });
    fs.writeFileSync(dotGit, `gitdir: ${path.relative(linked, gitDir).replace(/\\/g, '/')}\n`);
    expect(sameDir(resolveGitCommonDir(linked)!, path.join(main, '.git'))).toBe(true);
  });

  it('git リポジトリーでなければ null', () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-commondir-'));
    expect(resolveGitCommonDir(base)).toBeNull();
  });

  it('.git ファイルが壊れていれば null', () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-commondir-'));
    fs.writeFileSync(path.join(base, '.git'), 'not a gitdir pointer\n');
    expect(resolveGitCommonDir(base)).toBeNull();
  });

  it('resolveGitDir は git rev-parse --git-dir と同じ場所 (linked worktree は自分専用の git-dir)', () => {
    const { main, linked } = makeRepo();
    for (const dir of [main, linked]) {
      const expected = path.resolve(dir, git(dir, 'rev-parse', '--git-dir').trim());
      expect(sameDir(resolveGitDir(dir)!, expected)).toBe(true);
    }
  });

  it('getOperationState / isMerging はその worktree の git-dir のマーカーだけを見る', async () => {
    const { main, linked } = makeRepo();
    const sub = path.join(linked, 'sub');
    fs.mkdirSync(sub);
    expect(await getOperationState(linked)).toBeNull();
    expect(await isMerging(linked)).toBe(false);
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'linked', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`);
    expect(await getOperationState(linked)).toBe('merge');
    expect(await isMerging(sub)).toBe(true); // 下位ディレクトリーからも worktree の root を辿る
    expect(await isMerging(main)).toBe(false); // main の git-dir には無い
  });
});