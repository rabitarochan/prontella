import { describe, expect, it } from 'vitest';
import { hashText, MAX_DRAFT_TEXT_LENGTH } from '../../editorState';
import { exportTabPayload, sanitizeTransferPayload } from './transferRegistry';
import type { FileEntry } from './useFileEntries';

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    kind: 'editor',
    path: 'a.ts',
    key: 'editor:a.ts',
    file: null,
    draft: '',
    error: '',
    warning: '',
    reloading: false,
    conflict: null,
    ...over,
  };
}

/** 読み込み済みのファイル内容 (null = バイナリー / 大きすぎて編集できない)。 */
const loaded = (content: string | null) => ({ content }) as NonNullable<FileEntry['file']>;

describe('exportTabPayload', () => {
  it('タブが無ければ運べない', () => {
    expect(exportTabPayload(undefined, undefined)).toBeNull();
  });

  it('preview は読み込みの状態に関わらずパスだけ運ぶ', () => {
    const preview = { kind: 'preview', path: 'a.md', key: 'preview:a.md' } as const;
    expect(exportTabPayload(entry(preview), undefined)).toEqual({ kind: 'preview', path: 'a.md' });
    expect(exportTabPayload(entry({ ...preview, file: loaded('# a') }), { text: 'x', baseHash: 'h' })).toEqual({
      kind: 'preview',
      path: 'a.md',
    });
  });

  it('読み込み前のタブは、復元待ちの編集をそのまま運ぶ (別のオブジェクトにして)', () => {
    expect(exportTabPayload(entry(), undefined)).toEqual({ kind: 'editor', path: 'a.ts', draft: undefined });
    const pending = { text: 'restored', baseHash: 'h0' };
    const out = exportTabPayload(entry(), pending);
    expect(out).toEqual({ kind: 'editor', path: 'a.ts', draft: pending });
    expect(out!.draft).not.toBe(pending);
  });

  it('読み込み済み: 未保存の編集があるときだけ、元にした内容のハッシュと一緒に運ぶ', () => {
    expect(exportTabPayload(entry({ file: loaded('disk'), draft: 'disk' }), undefined)).toEqual({
      kind: 'editor',
      path: 'a.ts',
    });
    expect(exportTabPayload(entry({ file: loaded('disk'), draft: 'edited' }), undefined)).toEqual({
      kind: 'editor',
      path: 'a.ts',
      draft: { text: 'edited', baseHash: hashText('disk') },
    });
    // 読み込みが済んだあとは、復元待ちの編集は見ない (エントリーの内容が正)
    expect(exportTabPayload(entry({ file: loaded('disk'), draft: 'disk' }), { text: 'stale', baseHash: 'h' })).toEqual({
      kind: 'editor',
      path: 'a.ts',
    });
  });

  it('編集できないファイル (バイナリー等) はパスだけ運ぶ', () => {
    expect(exportTabPayload(entry({ file: loaded(null), draft: '' }), undefined)).toEqual({
      kind: 'editor',
      path: 'a.ts',
    });
  });

  it('未保存の編集が上限を超えていたら運ばない。ちょうど上限は運ぶ', () => {
    const over = entry({ file: loaded('disk'), draft: 'x'.repeat(MAX_DRAFT_TEXT_LENGTH + 1) });
    expect(exportTabPayload(over, undefined)).toBeNull();
    const at = entry({ file: loaded('disk'), draft: 'x'.repeat(MAX_DRAFT_TEXT_LENGTH) });
    expect(exportTabPayload(at, undefined)).not.toBeNull();
  });

  it('組み立てた payload は受け側の検証をそのまま通る', () => {
    for (const e of [
      entry(),
      entry({ file: loaded('disk'), draft: 'edited' }),
      entry({ kind: 'preview', path: 'a.md', key: 'preview:a.md' }),
    ]) {
      const payload = exportTabPayload(e, undefined)!;
      const { draft, ...rest } = payload;
      expect(sanitizeTransferPayload(payload)).toEqual(draft ? payload : rest);
    }
  });
});

describe('sanitizeTransferPayload', () => {
  it('正常な editor payload (draft あり/なし) を通す', () => {
    expect(sanitizeTransferPayload({ kind: 'editor', path: 'a.ts' })).toEqual({
      kind: 'editor',
      path: 'a.ts',
    });
    const withDraft = sanitizeTransferPayload({
      kind: 'editor',
      path: 'a.ts',
      draft: { text: 'unsaved', baseHash: 'h1' },
    });
    expect(withDraft).toEqual({ kind: 'editor', path: 'a.ts', draft: { text: 'unsaved', baseHash: 'h1' } });
  });

  it('preview payload を通すが、draft 付き preview は拒否する', () => {
    expect(sanitizeTransferPayload({ kind: 'preview', path: 'a.md' })).toEqual({
      kind: 'preview',
      path: 'a.md',
    });
    expect(
      sanitizeTransferPayload({ kind: 'preview', path: 'a.md', draft: { text: 'x', baseHash: 'h' } }),
    ).toBeNull();
  });

  it('不正な kind / 空パス / ".." セグメントを拒否する', () => {
    expect(sanitizeTransferPayload({ kind: 'x' as never, path: 'a.ts' })).toBeNull();
    expect(sanitizeTransferPayload({ kind: 'editor', path: '' })).toBeNull();
    expect(sanitizeTransferPayload({ kind: 'editor', path: '../secret.ts' })).toBeNull();
    expect(sanitizeTransferPayload({ kind: 'editor', path: 'dir/../a.ts' })).toBeNull();
  });

  it('draft の形が壊れている・上限超過なら payload ごと拒否する (削って運ばない)', () => {
    expect(
      sanitizeTransferPayload({
        kind: 'editor',
        path: 'a.ts',
        draft: { text: 123 as never, baseHash: 'h' },
      }),
    ).toBeNull();
    expect(
      sanitizeTransferPayload({
        kind: 'editor',
        path: 'a.ts',
        draft: { text: 'x'.repeat(MAX_DRAFT_TEXT_LENGTH + 1), baseHash: 'h' },
      }),
    ).toBeNull();
    // ちょうど上限は通す
    expect(
      sanitizeTransferPayload({
        kind: 'editor',
        path: 'a.ts',
        draft: { text: 'x'.repeat(MAX_DRAFT_TEXT_LENGTH), baseHash: 'h' },
      }),
    ).not.toBeNull();
  });
});
