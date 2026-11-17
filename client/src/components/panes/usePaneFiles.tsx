// タイルの右ペイン / 下ペインに置いたファイルタブの持ち主 (ペイン 1 つにつき 1 つ)。
//
// FilesTab のうち「開いているファイルの実行時状態」だけを抜き出したもの:
// 読み込み・編集・保存・未保存の編集の永続化・ディスクとの突き合わせ・別パネルとの
// タブ転送。ツリー / 検索 / グループ分割は持たない — タブの並びと分割はペインの
// タブ層 (SessionTabsPanel) が、種類の違うタブと一緒に持つ。
//
// 部品は FilesTab と共有する: 状態のプールは useFileEntries、本文は EditorGroupPane
// (タブ列なし)、保存形式は editorState の leaf スライス (キー = ペインの id)、転送は
// transferRegistry。ペインの id が FilesTab の leafId と同じ役割 (Monaco のモデル URI の
// 名前空間 / LSP ワークスペース / 転送レジストリーの宛先) を果たすので、FilesTab から
// 見るとペインは「別のタイルのファイルパネル」と区別が付かない。
//
// FilesTab との違い:
// - 本文はタブ 1 枚につき EditorGroupPane 1 つ (タブ 1 枚 = 1 グループ扱い)。中身は
//   タブ層の安定 host へポータルされるので、ペインの中でタブを動かしても Monaco は
//   作り直されない
// - 定義ジャンプの着地先はこのペインの中 (新しいタブとして開く)
// - ステータスバー (行:列 / 改行コード / 文字コード) は出さない

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type * as monaco from 'monaco-editor';
import {
  loadLeafEditorState,
  MAX_OPEN_FILES,
  refKey,
  saveLeafEditorState,
  tabKey,
  type OpenTabRef,
} from '../../editorState';
import { useT } from '../../i18n';
import { paneFileGroupId, paneFilesToGroups } from '../../layout/paneTabs';
import type { TabDrag } from '../../layout/tabDnd';
import { registerLspWorkspace, unregisterLspWorkspace } from '../../lsp/workspaces';
import ExternalFileModal from '../ExternalFileModal';
import { allGroups, distinctRefs } from '../files/editorGroups';
import EditorGroupPane, { type PaneHandle, type PaneShared } from '../files/EditorGroupPane';
import { disposeModelsSoon } from '../files/monacoSave';
import {
  exportTabPayload,
  getTransferHandle,
  registerTransferHandle,
  sanitizeTransferPayload,
  unregisterTransferHandle,
} from '../files/transferRegistry';
import { isDirtyEntry, useFileEntries, type FileEntry } from '../files/useFileEntries';
import { useGitGutter } from '../files/useGitGutter';

/** ウィンドウ復帰時の突き合わせの最小間隔 (focus と visibilitychange の二重発火よけ。FilesTab と同じ)。 */
const DISK_SYNC_MIN_INTERVAL_MS = 300;

const NO_GROUPS = paneFilesToGroups([]);

// タブ 1 枚の本文。モジュールトップレベルに置く (親の再レンダーで identity が変わると
// Monaco ごと remount される。pj-client-ui-state §1)。
function PaneFileTab({
  tab,
  visible,
  active,
  entries,
  shared,
  onSync,
}: {
  tab: OpenTabRef;
  /** このタブが今見えているか (ペインが開いていて、グループのアクティブタブ)。 */
  visible: boolean;
  /** ペインのアクティブグループに属しているか。 */
  active: boolean;
  entries: Record<string, FileEntry>;
  shared: PaneShared;
  /** ディスクと突き合わせる (見えるようになった / ウィンドウへ戻った)。 */
  onSync: (key: string) => void;
}) {
  const key = refKey(tab);
  const group = useMemo(
    () => ({ type: 'leaf' as const, id: paneFileGroupId(key), tabs: [tab], activeKey: key }),
    [key, tab],
  );

  const syncRef = useRef(onSync);
  syncRef.current = onSync;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastSyncAtRef = useRef(0);

  // 監視もポーリングもしない。見えるようになったときと、ウィンドウへ戻ったときだけ
  // 突き合わせる (FilesTab と同じ方針)。
  const wasVisibleRef = useRef(false);
  useEffect(() => {
    const was = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (visible && !was) {
      lastSyncAtRef.current = performance.now();
      syncRef.current(key);
    }
  }, [visible, key]);

  useEffect(() => {
    const onActivate = () => {
      if (document.visibilityState !== 'visible' || !visibleRef.current) return;
      const now = performance.now();
      if (now - lastSyncAtRef.current < DISK_SYNC_MIN_INTERVAL_MS) return;
      lastSyncAtRef.current = now;
      syncRef.current(key);
    };
    window.addEventListener('focus', onActivate);
    document.addEventListener('visibilitychange', onActivate);
    return () => {
      window.removeEventListener('focus', onActivate);
      document.removeEventListener('visibilitychange', onActivate);
    };
  }, [key]);

  return (
    <EditorGroupPane chromeless group={group} isActiveGroup={active} entries={entries} message="" shared={shared} />
  );
}

export interface PaneFiles {
  /** 開いているファイルタブのキー (editorState.tabKey)。並びは開いた順 — タブ順はタブ層が持つ。 */
  keys: string[];
  /** 保存結果などの短いメッセージ ('' = なし)。 */
  message: string;
  isDirty: (key: string) => boolean;
  /**
   * ファイルをこのペインのタブとして開く。既に開いていればそのタブを前面に出す。
   * 枚数の上限で開けなかったら false (知らせは出し済み)。
   */
  open: (ref: OpenTabRef) => boolean;
  /** タブを閉じる。確認はしない (未保存の確認は呼び出し側が先に済ませる)。 */
  remove: (key: string) => void;
  /**
   * よそのファイルパネル (タイルの FilesTab / ほかのペイン) から落とされたタブを
   * 引き取る。未保存の編集ごと運び、成立したら元のパネルから外す。
   * 既に同じファイルを開いている / 運べない (未保存の編集が大きすぎる) / 枚数の上限
   * なら false — そのとき元のパネルのタブは無傷で残る。
   */
  importFrom: (drag: TabDrag) => boolean;
  /** タブ 1 枚の中身。 */
  renderTab: (key: string, ctx: { visible: boolean; active: boolean }) => ReactNode;
  /** 前面に出してほしいタブ (開き直し / 定義ジャンプの着地)。SessionTabsPanel の activateRequest へ渡す。 */
  activateRequest: { key: string; seq: number } | null;
  /** ペインの外に出すもの (読み取り専用ビューアーのモーダル)。 */
  overlays: ReactNode;
}

export function usePaneFiles(root: string, paneId: string): PaneFiles {
  // Restored exactly once at mount (lazy initializer). WorktreeView は worktree ごとに
  // key を付けてマウントされるので、root がマウント中に変わることは無い。
  const [initial] = useState(() => {
    const state = loadLeafEditorState(root, paneId);
    return {
      refs: state ? distinctRefs(state.groups) : [],
      drafts: state?.drafts ?? {},
      viewStates: state?.viewStates ?? {},
    };
  });
  const [refs, setRefs] = useState<OpenTabRef[]>(initial.refs);
  // 連続した操作 (開く → すぐ転送で外す等) が古い配列を見ないよう、ref を正にする
  const refsRef = useRef(refs);
  const commitRefs = (next: OpenTabRef[]) => {
    refsRef.current = next;
    setRefs(next);
  };

  const entriesApi = useFileEntries(root, paneId, initial);
  // 長寿命のコールバック (転送レジストリー / LSP) から最新を読むための参照
  const apiRef = useRef(entriesApi);
  apiRef.current = entriesApi;
  const gitGutter = useGitGutter(root, paneId);

  const paneHandlesRef = useRef(new Map<string, PaneHandle>());
  const pendingRevealRef = useRef<{ path: string; line: number; column: number } | null>(null);
  // EditorGroupPane は「アクティブグループ」だけが定義ジャンプを消化する。ペインでは
  // タブ 1 枚 = 1 グループなので、最後に触った / ジャンプ先のタブをアクティブとして扱う。
  // (木のほうは本文から読まれない。型を満たすための空の木)
  const groupsStateRef = useRef({ root: NO_GROUPS, activeGroupId: '' });
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  // 下で定義する sync (ディスクとの突き合わせ) を、先に定義する open から呼ぶための参照
  const syncRef = useRef<(key: string) => void>(() => {});
  const [externalView, setExternalView] = useState<{
    model: monaco.editor.ITextModel;
    line: number;
    column: number;
  } | null>(null);
  const [activateRequest, setActivateRequest] = useState<{ key: string; seq: number } | null>(null);

  // ---- 永続化 --------------------------------------------------------------

  const flush = useCallback(() => {
    for (const handle of paneHandlesRef.current.values()) handle.stash();
    const groups = paneFilesToGroups(refsRef.current);
    saveLeafEditorState(root, paneId, {
      groups,
      activeGroupId: allGroups(groups)[0].id,
      viewStates: apiRef.current.viewStatesRef.current,
      drafts: apiRef.current.collectDrafts(refsRef.current.map(refKey)),
    });
  }, [root, paneId]);

  // タブの顔ぶれが変わったら保存する
  useEffect(() => {
    flush();
  }, [refs, flush]);

  // 入力のたびに走るが、実際に書くのは最後の変更から 1 秒後 (FilesTab と同じ)。
  // 保存できない大きさの編集には、その場で警告を立てる (黙って落とさない)
  useEffect(() => {
    const timer = setTimeout(flush, 1000);
    apiRef.current.flagOversizeDrafts();
    return () => clearTimeout(timer);
  }, [entriesApi.entries, flush]);

  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [flush]);

  // マウント時: 復元したタブを読み込む。アンマウント時: 保存して、このペインが作った
  // モデルを捨てる (モデルの名前空間は paneId)。
  useEffect(() => {
    const api = apiRef.current;
    for (const e of Object.values(api.entriesRef.current)) {
      if (e.file === null) api.loadFile(e.key, e.path);
    }
    return () => {
      flush();
      disposeModelsSoon(
        Object.values(apiRef.current.entriesRef.current)
          .filter((e) => e.kind === 'editor')
          .map((e) => `${paneId}/${e.path}`),
      );
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 開く / 閉じる --------------------------------------------------------

  const flashMessage = useCallback((text: string) => {
    apiRef.current.setMessage(text);
    setTimeout(() => apiRef.current.setMessage(''), 2500);
  }, []);

  const requestActivate = useCallback((key: string) => {
    setActivateRequest((prev) => ({ key, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  /**
   * もう 1 枚開けるか。開けなければ知らせを出して false。
   *
   * 上限は保存形式の側にある: editorState の検証は 1 スライスにつき MAX_OPEN_FILES 枚
   * までしか復元しない。それより多く開かせると、超えたぶんがリロードで**未保存の編集ごと**
   * 黙って消える。FilesTab は古い未編集のタブを自動で閉じて収めるが、ペインはどのタブが
   * 前面に出ているかを知らない (並びはタブ層が持つ) ので、見ているタブを勝手に閉じる
   * 危険を避けて「開かない」に倒す。
   */
  const canOpenMore = useCallback((): boolean => {
    if (refsRef.current.length < MAX_OPEN_FILES) return true;
    flashMessage(`⚠ ${tRef.current('pane.tooManyFiles', { n: MAX_OPEN_FILES })}`);
    return false;
  }, [flashMessage]);

  const open = useCallback(
    (ref: OpenTabRef): boolean => {
      const key = refKey(ref);
      const existing = refsRef.current.some((r) => refKey(r) === key);
      if (!existing) {
        if (!canOpenMore()) return false;
        commitRefs([...refsRef.current, ref]);
      }
      apiRef.current.ensureEntries([ref]);
      apiRef.current.loadFile(key, ref.path);
      // 新しいタブはタブ層が取り込むときに前面へ出す。既に開いているタブは、こちらから
      // 頼まないと前面に出ない (FilesTab の「開き直し = 再アクティブ化」と揃える)
      requestActivate(key);
      if (existing) syncRef.current(key);
      return true;
    },
    [canOpenMore, requestActivate],
  );

  const remove = useCallback((key: string) => {
    if (!refsRef.current.some((r) => refKey(r) === key)) return;
    commitRefs(refsRef.current.filter((r) => refKey(r) !== key));
    const groupId = paneFileGroupId(key);
    delete apiRef.current.viewStatesRef.current[groupId];
    paneHandlesRef.current.delete(groupId);
    const p = pendingRevealRef.current;
    if (p && tabKey('editor', p.path) === key) pendingRevealRef.current = null;
    // モデル・未保存の編集・復元待ちの draft をまとめて捨てる
    apiRef.current.disposeKeys([key]);
  }, []);

  // ---- 別パネルとのタブ転送 --------------------------------------------------

  const importFrom = useCallback(
    (drag: TabDrag): boolean => {
      const src = getTransferHandle(drag.sourceLeafId);
      const payload = src?.exportTab(drag.key);
      const sanitized = payload ? sanitizeTransferPayload(payload) : null;
      if (!src || !sanitized) return false;
      const ref: OpenTabRef = { kind: sanitized.kind, path: sanitized.path };
      const key = refKey(ref);
      // 既に開いていたら転送しない (未保存の編集をマージしない)。既存のタブを前に出す
      if (refsRef.current.some((r) => refKey(r) === key)) {
        requestActivate(key);
        return false;
      }
      // 運んだ編集を積む前に確かめる (積んでから断ると、行き場の無い編集が残る)
      if (!canOpenMore()) return false;
      // 未保存の編集は復元待ちとして先に積む。読み込みのときに、元にしたディスク内容と
      // 照合して載せ直される (FilesTab のタイル間転送と同じ経路)
      if (sanitized.kind === 'editor' && sanitized.draft) {
        apiRef.current.draftsRef.current[sanitized.path] = sanitized.draft;
      }
      open(ref);
      src.removeTabAfterTransfer(drag.sourceGroupId, drag.key);
      return true;
    },
    [open, canOpenMore, requestActivate],
  );

  // このペインを転送の宛先 / 送り元として公開する (paneId がアドレス)
  useEffect(() => {
    registerTransferHandle(paneId, {
      exportTab: (key) => {
        const api = apiRef.current;
        const e = api.entriesRef.current[key];
        return exportTabPayload(e, e ? api.draftsRef.current[e.path] : undefined);
      },
      // 内容は引っ越し済みなので確認しない
      removeTabAfterTransfer: (_groupId, key) => remove(key),
    });
    return () => unregisterTransferHandle(paneId);
  }, [paneId, remove]);

  // ---- 定義ジャンプ (LSP) ---------------------------------------------------

  const openAtLine = useCallback(
    (path: string, line: number, column: number) => {
      const ref: OpenTabRef = { kind: 'editor', path };
      const key = refKey(ref);
      const groupId = paneFileGroupId(key);
      pendingRevealRef.current = { path, line, column };
      groupsStateRef.current.activeGroupId = groupId;
      if (!open(ref)) {
        // 開けなかった (枚数の上限)。飛び先を覚えたままにしない
        pendingRevealRef.current = null;
        return;
      }
      // 既に開いていて読み込み済みなら、その場で飛ぶ (それ以外は本文の effect が消化する)
      paneHandlesRef.current.get(groupId)?.tryReveal();
    },
    [open],
  );

  useEffect(() => {
    registerLspWorkspace(paneId, {
      root,
      openAtLine,
      openExternal: (model, line, column) => setExternalView({ model, line, column }),
      notify: flashMessage,
    });
    return () => unregisterLspWorkspace(paneId);
  }, [root, paneId, openAtLine, flashMessage]);

  // ---- 本文 (EditorGroupPane) との連携 ---------------------------------------

  const sync = useCallback(
    (key: string) => {
      const api = apiRef.current;
      const e = api.entriesRef.current[key];
      if (!e) return;
      if (e.kind === 'preview') {
        api.refreshPreviewTab(key, e.path);
      } else {
        void api.syncFromDisk(key, paneHandlesRef.current.get(paneFileGroupId(key))?.getEditor() ?? null);
      }
      // ガター差分の比較基準 (index の内容) も同じきっかけで取り直す
      gitGutter.refresh();
    },
    // gitGutter.refresh は安定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  syncRef.current = sync;

  /** グループ id (= タブ 1 枚) → タブのキー。 */
  const keyOfGroup = (groupId: string): string | null =>
    refsRef.current.map(refKey).find((key) => paneFileGroupId(key) === groupId) ?? null;

  const noop = () => {};
  const shared: PaneShared = {
    root,
    leafId: paneId,
    entriesRef: entriesApi.entriesRef,
    viewStatesRef: entriesApi.viewStatesRef,
    indentAppliedRef: entriesApi.indentAppliedRef,
    pendingRevealRef,
    groupsStateRef,
    modelPath: entriesApi.modelPath,
    registerPane: (groupId, handle) => {
      if (handle) paneHandlesRef.current.set(groupId, handle);
      else paneHandlesRef.current.delete(groupId);
    },
    onEditorInstance: noop,
    saveGroup: (groupId) => {
      const key = keyOfGroup(groupId);
      if (key) void apiRef.current.save(key, paneHandlesRef.current.get(groupId)?.getEditor() ?? null);
    },
    setDraft: entriesApi.setDraft,
    persistNow: flush,
    // タブ列・分割・ドロップ受けはペインのタブ層が持つ (本文は chromeless) ので呼ばれない
    switchTab: noop,
    closeTab: noop,
    splitGroup: noop,
    equalizeGroups: noop,
    dropOnTabStrip: noop,
    dropOnEditorZone: noop,
    groupCount: 1,
    openPreview: (path) => {
      open({ kind: 'preview', path });
    },
    openFile: (path) => {
      open({ kind: 'editor', path });
    },
    refreshPreview: entriesApi.refreshPreviewTab,
    applyDiskVersion: entriesApi.applyDiskVersion,
    dismissDiskChange: entriesApi.dismissDiskChange,
    focusGroup: (groupId) => {
      groupsStateRef.current.activeGroupId = groupId;
    },
  };

  const entries = entriesApi.entries;

  return {
    keys: refs.map(refKey),
    message: entriesApi.message,
    isDirty: (key) => isDirtyEntry(entries[key] ?? null),
    open,
    remove,
    importFrom,
    renderTab: (key, ctx) => {
      const tab = refs.find((r) => refKey(r) === key);
      if (!tab) return null;
      return (
        <PaneFileTab
          tab={tab}
          visible={ctx.visible}
          active={ctx.active}
          entries={entries}
          shared={shared}
          onSync={sync}
        />
      );
    },
    activateRequest,
    overlays: (
      <>
        {externalView && (
          <ExternalFileModal
            model={externalView.model}
            line={externalView.line}
            column={externalView.column}
            onClose={() => setExternalView(null)}
          />
        )}
      </>
    ),
  };
}
