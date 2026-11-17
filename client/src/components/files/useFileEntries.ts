// ファイル実行時状態のプール (leaf に 1 つ)。キーは tabKey(kind, path)。
// グループツリー (editorGroups.ts) はタブ参照だけを持ち、内容・draft・dirty・
// エラーは全てこのプールにある — 同一ファイルを複数グループで開いても
// エントリー (と Monaco モデル) は 1 つで、編集・保存・dirty 表示が自然に共有される。
//
// FilesTab.tsx (コーディネーター) から移設したロジックの持ち主:
// load/reconcile・save (formatOnSave / .editorconfig 再取得含む)・
// エンコーディング指定リロード・path 単位のリソース参照 (indent/EOL override・
// 復元待ち draft・viewState) と一括破棄 (disposeKeys)。

import { useCallback, useRef, useState } from 'react';
import type { OnMount } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import { api } from '../../api';
import {
  hashText,
  MAX_DRAFT_TEXT_LENGTH,
  tabKey,
  type OpenTabRef,
  type TabKind,
} from '../../editorState';
import { bumpGitEpoch } from '../../gitEpoch';
import { notifyDocumentSaved } from '../../lsp/documents';
import { useT, type StringKey } from '../../i18n';
import type { FileContent } from '../../types';
import { basename } from '../editorTabs';
import { decideDiskSync, diskHash, shouldCheckDisk } from './diskSync';
import { charsetToEncoding, disposeModelsSoon, formatOnSave } from './monacoSave';

// Tab identity is `{kind, path}` (see editorState.ts's OpenTabRef), not `path` alone — an
// editor tab and a preview tab for the same path are distinct entries. `key` is the derived
// identity string used for React keys / lookups; `path` stays on the entry too since most
// code (api.file, modelPath, viewStates, ...) only ever needs the path.
export interface FileEntry {
  kind: TabKind;
  path: string;
  key: string;
  file: FileContent | null; // null while loading
  draft: string;
  error: string;
  /** Set when a restored draft was applied over disk content that changed while the tab was away. */
  warning: StringKey | '';
  /** ディスク突き合わせ (syncFromDisk) が進行中。ペイン側が遅延させてオーバーレイを出す。 */
  reloading: boolean;
  /** 編集中に外部変更が見つかったときの、未回答のディスク内容。バナーで選ばせる。 */
  conflict: FileContent | null;
}

export type MonacoEditor = Parameters<OnMount>[0];

// sanitizeEditorState (editorState.ts) silently drops any draft over
// MAX_DRAFT_TEXT_LENGTH on restore, so a draft that big is invisible to the
// user unless flagged explicitly (flagOversizeDrafts below). Holds the StringKey
// (not the resolved text) so translate() can resolve it at render time — this
// constant also doubles as the sentinel value compared against, so the field
// itself stays a StringKey end to end.
const OVERSIZE_DRAFT_WARNING: StringKey = 'files.oversizeDraftWarning';

// Preview tabs have no draft/file-content notion of their own (they render the editor
// tab's — or disk's — content read-only), so dirtiness is an editor-only concept.
export function isDirtyEntry(e: FileEntry | null | undefined): boolean {
  return !!e && e.kind === 'editor' && !!e.file && e.file.content !== null && e.draft !== e.file.content;
}

function placeholderEntry(ref: OpenTabRef): FileEntry {
  return {
    kind: ref.kind,
    path: ref.path,
    key: tabKey(ref.kind, ref.path),
    file: null,
    draft: '',
    error: '',
    warning: '',
    reloading: false,
    conflict: null,
  };
}

function entriesFromRefs(refs: OpenTabRef[]): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  for (const ref of refs) {
    const key = tabKey(ref.kind, ref.path);
    if (!out[key]) out[key] = placeholderEntry(ref);
  }
  return out;
}

export interface FileEntriesInit {
  refs: OpenTabRef[];
  drafts: Record<string, { text: string; baseHash: string }>;
  /** groupId -> path -> viewState (editorState.ts v2 の形のまま保持する) */
  viewStates: Record<string, Record<string, unknown>>;
}

export function useFileEntries(root: string, leafId: string, init: FileEntriesInit) {
  const t = useT();
  const [entries, setEntries] = useState<Record<string, FileEntry>>(() =>
    entriesFromRefs(init.refs),
  );
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  const loadedRef = useRef(new Set<string>()); // keys whose load is in flight or done

  // draftsRef holds only RESTORED drafts that loadFile hasn't reconciled yet
  // (see loadFile below) — once an entry finishes loading, its entry here is
  // deleted and the coordinator's flush computes what to persist straight from
  // the live entries instead. So this ref is a "pending restore" queue, not the
  // authoritative draft store.
  const draftsRef = useRef<Record<string, { text: string; baseHash: string }>>(init.drafts);

  // viewState (カーソル位置・スクロール位置) は各グループペインの stash/restore で
  // ライブ管理する。キーは (groupId, path) — 同一ファイルでもグループごとに
  // 別のスクロール位置を持つため。drafts と違い path だけでは足りない。
  const viewStatesRef = useRef<Record<string, Record<string, unknown>>>(init.viewStates);

  // インデント設定を適用済みのモデル(のパス)。モデルは全参照が閉じられると
  // 破棄されるので、disposeKeys / root 切替で該当エントリも消して再適用させる。
  const indentAppliedRef = useRef(new Set<string>());

  // ステータスバーで EOL を明示選択したパスの集合。保存時にこの集合に含まれる
  // パスは formatOnSave の editorconfig 由来 EOL 強制をスキップする(ユーザーの意思が
  // .editorconfig より優先)。indentAppliedRef と同じ寿命管理(全参照 close / root 切替で
  // 削除)。ただし保存成功時にはクリアしない — 同じタブで保存を繰り返しても選択は維持される。
  // モデル共有のため path 単位が正しい (グループ単位ではない)。
  const eolOverrideRef = useRef(new Set<string>());

  // 「編集を継続」で見送ったディスク内容の指紋 (path -> diskHash)。同じ内容では二度と
  // 聞かないためのもので、ディスクがさらに別内容へ変われば指紋が変わって再度提示される。
  // モデル同様パス単位が正しい — 同じファイルを複数グループで開いても判断は 1 つ。
  // 寿命は disposeKeys / resetAll に加えて「その記録が無意味になったとき」= 保存・
  // 再読み込み・最新の取り込み。eolOverrideRef (ユーザーの恒久的な選択なので保存では
  // 解除しない) とは意図が違うので、そこだけ揃えない。
  const ignoredDiskHashRef = useRef(new Map<string, string>());

  // syncFromDisk の世代カウンター (key -> seq)。応答が返るまでにタブが閉じた・root が
  // 変わった・より新しいチェックが走った場合に、古い応答を捨てるために使う。
  const syncSeqRef = useRef(new Map<string, number>());

  const rootRef = useRef(root);
  rootRef.current = root;
  const leafIdRef = useRef(leafId);
  leafIdRef.current = leafId;

  // Monaco models are global and keyed by path; two FilesTab instances (one per tile)
  // opening the same path would otherwise fight over one model and dispose each other's
  // drafts. Namespace every model URI with `leafId` (stable per tile leaf, unique across
  // leaves). Groups within one leaf deliberately SHARE the model (edits sync live), so
  // no group component in the URI.
  const modelPath = useCallback((path: string) => `${leafIdRef.current}/${path}`, []);

  /** Create placeholder entries for refs not in the pool yet. */
  const ensureEntries = useCallback((refs: OpenTabRef[]) => {
    setEntries((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const ref of refs) {
        const key = tabKey(ref.kind, ref.path);
        if (!next[key]) {
          next[key] = placeholderEntry(ref);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Load a file's content into its entry. Shared by openTab (user-initiated)
  // and the mount / root-change restore paths (entries whose `file` starts null).
  const loadFile = useCallback(
    (key: string, path: string) => {
      if (loadedRef.current.has(key)) return;
      loadedRef.current.add(key);
      api
        .file(root, path)
        .then((f) => {
          // Reconcile a restored (persisted) draft against the just-loaded disk
          // content. draftsRef is editor-only (keyed by path), so only the editor
          // entry for this path consults it — a preview entry loading the same path
          // must not steal or drop the editor entry's pending restore. Resolved
          // either way below, so drop it from the pending bucket now — the
          // coordinator's flush computation takes over from here for this path.
          const isEditorLoad = key === tabKey('editor', path);
          const pending = isEditorLoad ? draftsRef.current[path] : undefined;
          if (isEditorLoad) delete draftsRef.current[path];

          setEntries((prev) => {
            const e = prev[key];
            if (!e) return prev;
            // R-1 (2026-07-27 レビュー指摘): 成功したロードは必ず前回のエラー表示を
            // クリアする。以前はここで error を引き継いでいたため、一度エラーに
            // なったタブ (プレビューの「更新」・エディターの再読み込み共通) は disk
            // 側が復旧して 200 が返ってきても永久にエラー表示のままだった。
            const base = { ...e, file: f, error: '' };
            let next: FileEntry;
            if (!pending || f.content === null) {
              // No persisted draft to reconcile, or the file can't be
              // edited here (binary/too large) — normal load.
              next = { ...base, draft: f.content ?? '' };
            } else if (f.content === pending.text) {
              // Disk already matches the draft — nothing to restore.
              next = { ...base, draft: f.content };
            } else if (hashText(f.content) === pending.baseHash) {
              // Disk is unchanged from the content the draft was based on
              // — safe to reapply.
              next = { ...base, draft: pending.text };
            } else {
              // Disk changed underneath the draft while the tab was away.
              // Apply the draft anyway (never silently discard it) but warn,
              // since saving now would overwrite the newer disk content.
              next = { ...base, draft: pending.text, warning: 'files.diskChangedWhileAwayWarning' };
            }
            return { ...prev, [key]: next };
          });
        })
        .catch((e: Error) => {
          loadedRef.current.delete(key); // allow retry on reopen
          setEntries((prev) =>
            prev[key] ? { ...prev, [key]: { ...prev[key], error: e.message } } : prev,
          );
        });
    },
    [root],
  );

  // Preview entries render disk content directly (no draft of their own), so a save made
  // through the editor tab isn't visible until the preview's content is refetched. Used
  // by openTab (reactivating an already-open preview tab), switchTo (switching TO a
  // preview tab via the tab strip), and MarkdownPreview's own refresh button.
  // Editor entries never call this — they have their own reload path (reloadWithEncoding).
  const refreshPreviewTab = useCallback(
    (key: string, path: string) => {
      loadedRef.current.delete(key);
      loadFile(key, path);
    },
    [loadFile],
  );

  // ---- ディスク突き合わせ (外部変更の取り込み) --------------------------------
  //
  // 判定そのものは diskSync.ts の純関数 (真理値表を vitest で固定済み)。ここは
  // 「fetch する / 結果をモデルへ反映する」という副作用だけを持つ。

  /**
   * ディスクの内容をエントリーとモデルへ反映する。reloadWithEncoding と同じ
   * URI 一致ガード付き setValue。違いは viewState (カーソル/スクロール) を挟んで
   * 復元すること — 外部変更の取り込みは「見ている位置を保ったまま」でないと使えない。
   */
  const applyDiskContent = useCallback(
    (key: string, path: string, f: FileContent, editor: MonacoEditor | null) => {
      // モデルは URI から直接引く。「編集中のタブから離れている間に応答が返る」経路が
      // あるため、editor.getModel() 一致を条件にすると、そのタブのモデルだけ古い内容の
      // まま entry だけ新しくなる (戻ってきたときに食い違う)。viewState の保存/復元は
      // 実際にそのモデルを表示しているときだけ意味を持つので、そこだけ一致を見る。
      const uri = monaco.Uri.parse(modelPath(path));
      const model = monaco.editor.getModel(uri);
      const attached = editor?.getModel()?.uri.toString() === uri.toString();
      const viewState = attached ? (editor?.saveViewState() ?? null) : null;

      setEntries((prev) =>
        prev[key]
          ? {
              ...prev,
              [key]: {
                ...prev[key],
                file: f,
                draft: f.content ?? '',
                error: '',
                warning: '',
                conflict: null,
              },
            }
          : prev,
      );

      // 内容が変わったのでインデント/EOL の再検出を許す (reloadWithEncoding と同じ扱い)。
      indentAppliedRef.current.delete(path);
      eolOverrideRef.current.delete(path);
      ignoredDiskHashRef.current.delete(path);

      if (f.content === null) {
        // 外部で binary / tooLarge になった。<Editor> はプレースホルダーに差し替わるので、
        // 残ったモデルが後でテキストに戻ったときに古い内容として復活しないよう捨てる。
        disposeModelsSoon([modelPath(path)]);
        return;
      }
      if (model) {
        model.setValue(f.content);
        // 行が減っていれば Monaco 側が範囲内へ丸めてくれる。
        if (attached && viewState) editor?.restoreViewState(viewState);
      }
      // モデルがまだ無い (一度も描画していないタブ) 場合は draft の更新だけで足りる —
      // 初回マウント時に defaultValue={active.draft} から作られる。
    },
    [modelPath],
  );

  /**
   * ウィンドウ/タブがアクティブになったときのディスク突き合わせ。
   * 変化なし → 何もしない、未編集で変化あり → 最新化、編集中で変化あり → conflict を立てる。
   */
  const syncFromDisk = useCallback(
    async (key: string, editor: MonacoEditor | null) => {
      const entry = entriesRef.current[key];
      if (!shouldCheckDisk(entry)) return;
      const path = entry.path;
      const rootAtStart = rootRef.current;
      const seq = (syncSeqRef.current.get(key) ?? 0) + 1;
      syncSeqRef.current.set(key, seq);

      // 開いたときのエンコーディングを維持する。省略するとサーバーが再判定し、
      // ユーザーの「エンコーディング指定で再読み込み」の選択を無言で覆す。
      const encoding = entry.file?.encoding ?? undefined;

      setEntries((prev) =>
        prev[key] ? { ...prev, [key]: { ...prev[key], reloading: true } } : prev,
      );
      try {
        const f = await api.file(rootAtStart, path, encoding);
        // 応答が返るまでに状況が変わっていたら捨てる (タブが閉じた / root 切替 / 追い越し)。
        if (syncSeqRef.current.get(key) !== seq) return;
        if (rootRef.current !== rootAtStart) return;
        const current = entriesRef.current[key];
        if (!current) return;

        const decision = decideDiskSync(current, f, ignoredDiskHashRef.current.get(path));
        if (decision.kind === 'apply') {
          applyDiskContent(key, path, f, editor);
        } else if (decision.kind === 'conflict') {
          // 未回答の conflict が既にあっても、常に最新のディスク内容で置き換える。
          setEntries((prev) =>
            prev[key] ? { ...prev, [key]: { ...prev[key], conflict: f } } : prev,
          );
        } else if (decision.kind === 'unchanged') {
          // 内容は同じ。editorconfig スナップショットだけ無料で新鮮になる。
          // draft / conflict / warning には触れない (未保存の編集を壊さないため)。
          setEntries((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], file: f } } : prev));
        }
      } catch {
        // 無言で握りつぶす。外部リネーム中の一瞬の 404 で、編集中の内容を
        // error プレースホルダーに差し替えてしまう方が害が大きい。
      } finally {
        if (syncSeqRef.current.get(key) === seq) {
          setEntries((prev) =>
            prev[key] ? { ...prev, [key]: { ...prev[key], reloading: false } } : prev,
          );
        }
      }
    },
    [applyDiskContent],
  );

  /** conflict バナーの「破棄して最新を読み込む」。 */
  const applyDiskVersion = useCallback(
    (key: string, editor: MonacoEditor | null) => {
      const entry = entriesRef.current[key];
      if (!entry?.conflict) return;
      applyDiskContent(key, entry.path, entry.conflict, editor);
    },
    [applyDiskContent],
  );

  /** conflict バナーの「編集を継続」。同じディスク内容では二度と聞かないよう記録する。 */
  const dismissDiskChange = useCallback((key: string) => {
    const entry = entriesRef.current[key];
    if (!entry?.conflict) return;
    ignoredDiskHashRef.current.set(entry.path, diskHash(entry.conflict));
    setEntries((prev) =>
      prev[key]
        ? {
            ...prev,
            [key]: {
              ...prev[key],
              conflict: null,
              // 保存すると外部の変更を上書きする、という警告は出し続ける。
              warning: 'files.diskChangedWhileAwayWarning',
            },
          }
        : prev,
    );
  }, []);

  const setDraft = useCallback((key: string, value: string) => {
    setEntries((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], draft: value } } : prev));
  }, []);

  // The unsaved edits to persist for `keys` (the tab keys currently open), keyed
  // by path. Computed fresh from the live entries on every flush — not read back
  // out of draftsRef, which only ever holds RESTORED entries not yet reconciled
  // by loadFile:
  //   - loaded, editable, dirty entries → the live draft text + a hash of the
  //     disk content it was based on (baseHash). Skipped over MAX_DRAFT_TEXT_LENGTH
  //     (sanitizeEditorState would drop it on restore anyway — symmetric by
  //     construction, both reference the same constant).
  //   - still-loading entries (file === null) → whatever restored draft
  //     draftsRef still has pending, carried through as-is.
  //   - loaded binary/tooLarge/clean entries → omitted entirely.
  const collectDrafts = useCallback((keys: string[]): Record<string, { text: string; baseHash: string }> => {
    const drafts: Record<string, { text: string; baseHash: string }> = {};
    for (const key of keys) {
      const e = entriesRef.current[key];
      if (!e || e.kind !== 'editor') continue;
      if (e.file === null) {
        const pending = draftsRef.current[e.path];
        if (pending) drafts[e.path] = pending;
      } else if (e.file.content !== null && isDirtyEntry(e) && e.draft.length <= MAX_DRAFT_TEXT_LENGTH) {
        drafts[e.path] = { text: e.draft, baseHash: hashText(e.file.content) };
      }
    }
    return drafts;
  }, []);

  // collectDrafts silently skips oversize drafts, so tell the user instead of
  // leaving them to discover it on the next reload: flag every entry whose
  // unsaved edit is too big to persist, and clear the flag once it no longer is.
  // Set/clear only ever touch OUR OVERSIZE_DRAFT_WARNING slot, and `prev` is
  // returned as-is when nothing changes (so calling this from an effect that
  // depends on `entries` cannot loop).
  const flagOversizeDrafts = useCallback(() => {
    setEntries((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, e] of Object.entries(prev)) {
        const oversize = isDirtyEntry(e) && e.draft.length > MAX_DRAFT_TEXT_LENGTH;
        if (oversize && e.warning === '') {
          changed = true;
          next[key] = { ...e, warning: OVERSIZE_DRAFT_WARNING };
        } else if (!oversize && e.warning === OVERSIZE_DRAFT_WARNING) {
          changed = true;
          next[key] = { ...e, warning: '' };
        } else {
          next[key] = e;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Path/kind-keyed cleanup for entries whose LAST group reference was removed
  // (close / move-away / eviction). Callers compute the orphan set via
  // editorGroups.orphanedKeysAfter — an entry still referenced by another group
  // must NOT be disposed here (that would silently destroy the shared unsaved
  // edit; this is the biggest accident point of the group model). Preview
  // entries have no draft/viewState/model of their own.
  const disposeKeys = useCallback(
    (keys: string[]) => {
      if (keys.length === 0) return;
      const modelPaths: string[] = [];
      for (const key of keys) {
        loadedRef.current.delete(key);
        // 進行中の syncFromDisk の応答を無効化する (閉じたタブへ書き戻さない)。
        syncSeqRef.current.delete(key);
        const sep = key.indexOf(':');
        const kind = key.slice(0, sep) as TabKind;
        const path = key.slice(sep + 1);
        if (kind === 'editor') {
          indentAppliedRef.current.delete(path);
          eolOverrideRef.current.delete(path);
          ignoredDiskHashRef.current.delete(path);
          delete draftsRef.current[path];
          for (const states of Object.values(viewStatesRef.current)) delete states[path];
          modelPaths.push(modelPath(path));
        }
      }
      if (modelPaths.length > 0) disposeModelsSoon(modelPaths);
      setEntries((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const key of keys) {
          if (next[key]) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [modelPath],
  );

  // encOverride は「指定エンコーディングで保存」用。非 dirty でも encOverride 付き
  // なら保存する(エンコーディング変換だけの保存を許す)。editor はアクティブ
  // グループのインスタンス — モデル共有なのでどのグループのものでも同じモデルに
  // 整形が乗る。
  const save = useCallback(
    async (key: string, editor: MonacoEditor | null, encOverride?: { encoding: string; bom: boolean }) => {
      const entry = entriesRef.current[key];
      if (!entry || entry.kind !== 'editor' || !entry.file || entry.file.content === null) return;
      const path = entry.path;
      if (entry.draft === entry.file.content && !encOverride) return;
      const ec = entry.file.editorconfig;
      // 新規(空)ファイルに限り editorconfig の charset を保存エンコーディングの
      // デフォルトにする(既存ファイルを勝手に文字コード変換しない)
      const isEmptyFile = entry.file.content === '' && entry.file.size === 0;
      const enc =
        encOverride ??
        (isEmptyFile && ec?.charset
          ? charsetToEncoding(ec.charset)
          : { encoding: entry.file.encoding ?? 'utf-8', bom: entry.file.hasBom });
      setSaving(true);
      try {
        // 保存時整形をモデルに適用してから getValue() を送る。アクティブなモデルが
        // 取れない特殊ケースでは整形をスキップして draft をそのまま送る(安全側)。
        const model = editor?.getModel();
        let content = entry.draft;
        if (model && model.uri.toString() === monaco.Uri.parse(modelPath(path)).toString()) {
          formatOnSave(model, ec, editor?.getSelections() ?? null, eolOverrideRef.current.has(path));
          content = model.getValue();
        }
        await api.saveFile(rootRef.current, path, content, enc);
        // 保存でディスクは自分の内容になったので、「見送り済み」の記録は無意味になる
        // (eolOverrideRef と違い、これはユーザーの恒久的な選択ではない)。
        ignoredDiskHashRef.current.delete(path);
        // Git パネル側の差分タブに、作業ツリーが変わったことを知らせる。
        // (ガター差分の基準は index なので自分の装飾は変わらない — 内容変更は
        //  useGitGutter の onDidChangeContent が既に拾っている。)
        bumpGitEpoch(rootRef.current);
        notifyDocumentSaved(leafIdRef.current, path);
        setEntries((prev) => {
          const e = prev[key];
          if (!e || !e.file) return prev;
          return {
            ...prev,
            [key]: {
              ...e,
              draft: content,
              file: { ...e.file, content, encoding: enc.encoding, hasBom: enc.bom },
              warning: '', // a successful save resolves any restore-time conflict
              conflict: null, // 外部変更の未回答バナーも同様に解消する
            },
          };
        });
        // .editorconfig を保存したら、開いている全「エディター」エントリーの editorconfig
        // スナップショットを再取得して反映する(修正 C — 開いた時点のスナップショットの
        // ままだと保存直後の変更が反映されない)。プレビューには適用対象の
        // editorconfig スナップショットがないので対象外。
        // draft/content/encoding/hasBom には触れない(専用エンドポイントを使うのはこの
        // 未保存編集の破壊を避けるため)。個別の再取得失敗は無視して旧値を保持し、
        // 保存自体の成功扱いは変えない。
        if (basename(path) === '.editorconfig') {
          const updates = await Promise.all(
            Object.values(entriesRef.current)
              .filter((e) => e.kind === 'editor' && e.file !== null)
              .map(async (e) => {
                try {
                  return { path: e.path, editorconfig: await api.editorConfig(rootRef.current, e.path) };
                } catch {
                  return null;
                }
              }),
          );
          setEntries((prev) => {
            const next = { ...prev };
            for (const [k, e] of Object.entries(prev)) {
              if (e.kind !== 'editor') continue;
              const u = updates.find((x) => x?.path === e.path);
              if (u && e.file) next[k] = { ...e, file: { ...e.file, editorconfig: u.editorconfig } };
            }
            return next;
          });
        }
        setMessage(t('files.savedMessage'));
        setTimeout(() => setMessage(''), 2500);
      } catch (e) {
        setMessage(`⚠ ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setSaving(false);
      }
    },
    [modelPath, t],
  );

  // 「エンコーディング指定で再読み込み」の実体。dirty 破棄の確認はコーディネーター
  // (FilesTab) 側で済ませてから呼ぶ。
  const reloadWithEncoding = useCallback(
    async (key: string, editor: MonacoEditor | null, encoding: string) => {
      const entry = entriesRef.current[key];
      if (!entry || entry.kind !== 'editor') return;
      const path = entry.path;
      try {
        const f = await api.file(rootRef.current, path, encoding);
        ignoredDiskHashRef.current.delete(path);
        setEntries((prev) =>
          prev[key]
            ? {
                ...prev,
                // draft is discarded here, so any restore-time conflict no longer applies
                [key]: {
                  ...prev[key],
                  file: f,
                  draft: f.content ?? '',
                  error: '',
                  warning: '',
                  conflict: null,
                },
              }
            : prev,
        );
        // uncontrolled モデルなので明示的に反映する(URI 一致ガード付き。
        // undo 履歴はリセットされるがリロードなので許容)。インデントも内容が変わったので
        // 再検出させる (ペインの毎レンダー effect が applyModelOptions を再適用する)。
        const model = editor?.getModel();
        if (
          f.content !== null &&
          model &&
          model.uri.toString() === monaco.Uri.parse(modelPath(path)).toString()
        ) {
          model.setValue(f.content);
          indentAppliedRef.current.delete(path);
          eolOverrideRef.current.delete(path);
        }
        setMessage('');
      } catch (e) {
        setMessage(`⚠ ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [modelPath],
  );

  /** Worktree 切替 (root change) 用の全リセット。呼び出し側がロードを再発火する。 */
  const resetAll = useCallback((next: FileEntriesInit) => {
    loadedRef.current.clear();
    indentAppliedRef.current.clear();
    eolOverrideRef.current.clear();
    ignoredDiskHashRef.current.clear();
    syncSeqRef.current.clear();
    draftsRef.current = next.drafts;
    viewStatesRef.current = next.viewStates;
    setEntries(entriesFromRefs(next.refs));
    setMessage('');
  }, []);

  return {
    entries,
    entriesRef,
    setEntries,
    saving,
    message,
    setMessage,
    loadedRef,
    draftsRef,
    viewStatesRef,
    indentAppliedRef,
    eolOverrideRef,
    modelPath,
    ensureEntries,
    loadFile,
    refreshPreviewTab,
    syncFromDisk,
    applyDiskVersion,
    dismissDiskChange,
    setDraft,
    collectDrafts,
    flagOversizeDrafts,
    disposeKeys,
    save,
    reloadWithEncoding,
    resetAll,
  };
}

export type FileEntriesApi = ReturnType<typeof useFileEntries>;
