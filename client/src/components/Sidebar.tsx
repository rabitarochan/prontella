import { useEffect, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { api } from '../api';
import { agentStatusOf, loadPref, savePref, useAgentStatusResolver } from '../agentEvents';
import { useT } from '../i18n';
import { beginRepoMutation, useDeck, worktreeLabel } from '../store';
import { removeWorktreeLocalState } from '../editorState';
import { leaves, type LeafNode } from '../layout/tileTree';
import { useWorkspaceDnd, WORKSPACE_DRAG_MIME } from '../layout/workspaceDnd';
import { activeWorkspace, allLeaves, focusedOwner } from '../layout/workspaces';
import {
  closeTilesWhere,
  getDoc,
  openWorktreeTile,
  parkTilesWhere,
  useWorkspaces,
} from '../layout/workspacesStore';
import {
  ARCHIVED_SECTION,
  PINNED_SECTION,
  UNGROUPED_SECTION,
  buildSections,
  groupSectionKey,
  isActive,
  isArchived,
  moveByOffset,
  moveGroupByOffset,
  nearestRect,
  planGroupChange,
  planGroupMove,
  planRepoMove,
  type RepoDropTarget,
  type SectionKey,
} from '../repoSections';
import type { ActiveRepo, AgentStatus, ArchivedRepo, Repo, RepoGroup, RepoMove } from '../types';
import StatusBadge from './StatusBadge';
import AddWorktreeModal from './AddWorktreeModal';
import { useConfirm } from './ConfirmDialog';
import ContextMenu, { type ContextMenuItem } from './ContextMenu';
import { usePrompt } from './PromptDialog';

const ARCHIVED_OPEN_KEY = 'prontella.sidebar.archivedOpen';
/** 閉じているセクション (SectionKey = `group:<id>` / `ungrouped`) の JSON 配列。 */
const COLLAPSED_KEY = 'prontella.sidebar.collapsedSections';

/**
 * dataTransfer に載せる型。text/plain にしない: テキストとして扱われると、エディターや
 * ターミナルへ落としたときに id の文字列が入力されてしまう。値自体は使わないが、
 * Firefox はデータが 0 個だとドラッグを開始しないので setData は必須。
 */
const DRAG_MIME = 'application/x-prontella-sidebar';

type Dragging = { kind: 'repo' | 'group'; id: string };

// モジュールスコープ: dragover 中は dataTransfer.getData() が空文字を返す (protected mode) ため、
// ドラッグ中の対象はここに持つ (React state だと dragover ハンドラーの外側からは読めるが、
// 同期性が保証しやすいモジュール変数の方を正とする)。アンマウント時に useEffect でリセットする。
let dragging: Dragging | null = null;

/** 落とし先の表示。repo = カードの上下の線 / section = 見出しの強調 / group = グループの上下の線。 */
type Indicator =
  | { kind: 'repo'; id: string; position: 'before' | 'after' }
  | { kind: 'section'; section: SectionKey }
  | { kind: 'group'; id: string; position: 'before' | 'after' };

function sameIndicator(a: Indicator | null, b: Indicator | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'section' || b.kind === 'section') {
    return a.kind === 'section' && b.kind === 'section' && a.section === b.section;
  }
  return a.kind === b.kind && a.id === b.id && a.position === b.position;
}

type Resolved =
  | { kind: 'repo'; order: string[]; move?: RepoMove; noop: boolean; indicator: Indicator }
  | { kind: 'group'; order: string[]; noop: boolean; indicator: Indicator };

type MenuTarget = { kind: 'repo'; id: string } | { kind: 'group'; id: string };

function loadCollapsed(): Set<SectionKey> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(collapsed: ReadonlySet<SectionKey>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    // private mode etc. — 開閉状態はメモリー上でのみ有効になる
  }
}

export default function Sidebar() {
  const t = useT();
  const {
    repos,
    groups,
    refresh,
    setError,
    reorderRepos,
    setRepoPinned,
    setRepoArchived,
    createGroup,
    renameGroup,
    deleteGroup,
    reorderGroups,
  } = useDeck();
  const { confirm: confirmDialog, dialog } = useConfirm();
  const { prompt: promptDialog, dialog: promptDlg } = usePrompt();
  // エージェント状態は /ws/events のプッシュから導出する (ポーリング間隔に依存させない)。
  const agentStatus = useAgentStatusResolver();
  const [worktreeTarget, setWorktreeTarget] = useState<ActiveRepo | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(() => loadPref(ARCHIVED_OPEN_KEY, false));
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [menu, setMenu] = useState<{ x: number; y: number; target: MenuTarget } | null>(null);
  // .dragging / .drop-* の描画用 (ドラッグ中の対象そのものはモジュール変数 dragging が正)
  const [dragState, setDragState] = useState<Dragging | null>(null);
  const [indicator, setIndicator] = useState<Indicator | null>(null);
  // worktree 行のドラッグ (ワークスペースへ落としてタイルを並べる)。repo / グループの並べ替え
  // とは別物で、落とし先もこの一覧の外にある (タイル) — 上の dragging には入れない
  const wsDragging = useWorkspaceDnd((s) => s.dragging);
  const wsDragStart = useWorkspaceDnd((s) => s.start);
  const wsDragEnd = useWorkspaceDnd((s) => s.end);
  // 強調する worktree = フォーカスのあるタイルの持ち主 (ワークスペースを出していなければ無し)
  const focusedRoot = useWorkspaces((s) => focusedOwner(s.doc)?.root ?? null);
  const focusedRepoId = useWorkspaces((s) => focusedOwner(s.doc)?.repoId ?? null);
  // 印を付ける worktree = 表示中のワークスペースにタイルがあるもの。デッキ等を出している
  // あいだも並びは残っているので印を出す — どれかを選ぶと、その並びへ戻る。
  // (購読は文字列で: 文書はフォーカスの移動でも変わるが、顔ぶれが同じなら描き直さない)
  const openRootsKey = useWorkspaces((s) =>
    leaves(activeWorkspace(s.doc).root)
      .map((l) => l.root)
      .join('\n'),
  );
  const openPaths = new Set(openRootsKey === '' ? [] : openRootsKey.split('\n'));

  useEffect(() => {
    return () => {
      dragging = null;
    };
  }, []);

  const sections = buildSections(repos, groups);

  // ---- ドラッグ & ドロップ ----------------------------------------------------
  //
  // 落とし先の判定は「ポインターが乗っている要素」ではなく、一覧 (.sidebar-list) 全体で受けて
  // **ポインターの y に最も近い候補**へ寄せる (repoSections.ts の nearestRect)。
  // 以前は repo 名の行だけが落とし先で、worktree 行・カードの隙間・一覧の余白ではドロップ
  // できず、線が出たまま離しても何も起きないことがあった。最近傍へ寄せる方式なら、
  // 一覧の中で離す限り必ずどこかに落ちる (落とせないのはアーカイブの境界を跨ぐ場合だけ)。

  const resolveDrop = (listEl: HTMLElement, y: number): Resolved | null => {
    const current = dragging;
    if (!current) return null;
    if (current.kind === 'repo') {
      // 候補 = repo カード (上半分 = 直前 / 下半分 = 直後) + 見出しと空グループ (そのセクションへ)
      const els = Array.from(listEl.querySelectorAll<HTMLElement>('[data-drop]'));
      const hit = nearestRect(els.map((el) => el.getBoundingClientRect()), y);
      if (!hit) return null;
      const el = els[hit.index];
      const id = el.dataset.dropId ?? '';
      const target: RepoDropTarget =
        el.dataset.drop === 'repo'
          ? { kind: 'repo', id, position: hit.position }
          : { kind: 'section', section: id };
      const plan = planRepoMove(repos, groups, current.id, target);
      return plan ? { kind: 'repo', ...plan, indicator: target } : null;
    }
    // グループの並べ替え: 候補はグループのブロック全体 (見出し + 中身) だけ
    const els = Array.from(listEl.querySelectorAll<HTMLElement>('[data-group-block]'));
    const hit = nearestRect(els.map((el) => el.getBoundingClientRect()), y);
    if (!hit) return null;
    const targetId = els[hit.index].dataset.groupBlock ?? '';
    const plan = planGroupMove(groups, current.id, targetId, hit.position);
    return plan
      ? { kind: 'group', ...plan, indicator: { kind: 'group', id: targetId, position: hit.position } }
      : null;
  };

  const startDrag = (e: DragEvent<HTMLElement>, item: Dragging) => {
    dragging = item;
    setDragState(item);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DRAG_MIME, item.id);
  };

  // dragend は Esc キャンセル時も、一覧の外で離したときも発火する。drop 側でも呼ぶのは、
  // ドラッグ元の要素がドラッグ中に DOM から消えると dragend がどこにも届かないため。
  const clearDrag = () => {
    dragging = null;
    setDragState(null);
    setIndicator(null);
  };

  // dragenter/dragover 共通。両方で e.preventDefault() を呼ばないと drop が発火しない。
  // 落とせない組み合わせ (resolveDrop が null) では preventDefault しない
  // (= ブラウザーが「ドロップ不可」カーソルを出し、drop も発火しない)。
  const handleListDrag = (e: DragEvent<HTMLDivElement>) => {
    if (!dragging) return; // このサイドバー発でないドラッグ (ファイル等) には関与しない
    const resolved = resolveDrop(e.currentTarget, e.clientY);
    if (!resolved) {
      setIndicator((prev) => (prev === null ? prev : null));
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // 落としても変わらない位置 (自分自身の上など) は受けるが、線は出さない
    const next = resolved.noop ? null : resolved.indicator;
    setIndicator((prev) => (sameIndicator(prev, next) ? prev : next));
  };

  // 一覧の外へ出たら線を消す。dragleave は子要素間の移動でも発火するので、行き先が
  // 一覧の中なら無視する。
  const handleListLeave = (e: DragEvent<HTMLDivElement>) => {
    const to = e.relatedTarget;
    if (to instanceof Node && e.currentTarget.contains(to)) return;
    setIndicator(null);
  };

  const handleListDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.preventDefault();
    const resolved = resolveDrop(e.currentTarget, e.clientY);
    clearDrag();
    if (!resolved || resolved.noop) return;
    if (resolved.kind === 'repo') void reorderRepos(resolved.order, resolved.move);
    else void reorderGroups(resolved.order);
  };

  // ---- 開閉 -------------------------------------------------------------------

  const toggleArchivedOpen = () => {
    setArchivedOpen((prev) => {
      const next = !prev;
      savePref(ARCHIVED_OPEN_KEY, next);
      return next;
    });
  };

  const toggleSection = (key: SectionKey) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      saveCollapsed(next);
      return next;
    });
  };

  // ---- repo の操作 --------------------------------------------------------------

  const addRepo = async () => {
    const path = await promptDialog({
      title: t('sidebar.addRepo'),
      message: t('sidebar.addRepoMessage'),
      placeholder: 'C:\\path\\to\\repo',
      confirmLabel: t('common.add'),
    });
    if (!path) return;
    beginRepoMutation();
    try {
      await api.addRepo(path.trim());
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // その repo のタイル。repo の id だけでなく worktree のパスでも拾う: タイルが覚えている
  // id は開いたときのもので、repo を登録し直すと変わる (タイルはパスで動き続ける)。
  const tilesOf = (repo: Repo) => {
    const paths = new Set(isActive(repo) ? repo.worktrees.map((w) => w.path) : []);
    return (leaf: LeafNode) => leaf.repoId === repo.id || paths.has(leaf.root);
  };

  const removeRepo = async (repo: Repo) => {
    const ok = await confirmDialog({
      title: t('sidebar.removeFromDeck'),
      message: t('sidebar.removeRepoMessage', { name: repo.name }),
      confirmLabel: t('common.remove'),
    });
    if (!ok) return;
    beginRepoMutation();
    await api.removeRepo(repo.id);
    // この repo のタイルを、裏のワークスペースのものも含めて全部外す。捨てずに取っておく —
    // 外すのはデッキの登録で、リポジトリーも、そこで開いていたファイルや未保存の編集も
    // 消すとは言っていない。登録し直して worktree を開けば、同じタイルが戻る
    parkTilesWhere(tilesOf(repo));
    await refresh();
  };

  const removeWorktree = async (repo: ActiveRepo, path: string) => {
    const ok = await confirmDialog({
      title: t('sidebar.removeWorktree'),
      message: t('sidebar.removeWorktreeMessage', { path }),
      confirmLabel: t('common.remove'),
      severity: 'danger',
    });
    if (!ok) return;
    try {
      await api.removeWorktree(repo.id, path, false);
      // タイルを閉じると中身が unmount され、FilesTab の cleanup flush が
      // editorState キーを再生成してしまう。その flush は refresh() のネットワーク
      // 往復中にコミットされるため、ローカル掃除は 閉じる → refresh の後(最後)に
      // 行う必要がある。順序を変えると削除したはずのキーが復活する。
      // 閉じるのはこの worktree のタイル全部 — 裏のワークスペースにあるものも。
      closeTilesWhere((leaf) => leaf.root === path);
      await refresh();
      removeWorktreeLocalState(path);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const force = await confirmDialog({
        title: t('sidebar.forceRemoveWorktree'),
        message: t('sidebar.forceRemoveWorktreeMessage', { message }),
        confirmLabel: t('sidebar.forceRemove'),
        severity: 'danger',
      });
      if (force) {
        let succeeded = false;
        try {
          await api.removeWorktree(repo.id, path, true);
          succeeded = true;
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
        // 通常パスと同じ順序制約(閉じる → refresh → ローカル掃除)。失敗時は
        // worktree がまだ存在するのでタイルもローカルの状態も残す。
        if (succeeded) closeTilesWhere((leaf) => leaf.root === path);
        await refresh();
        if (succeeded) removeWorktreeLocalState(path);
      }
    }
  };

  // タイルを開いている repo のアーカイブ: タイルを外す → API → refresh()。
  // 先に外すのは、アーカイブした瞬間に repo が一覧から「アーカイブ済み」へ変わり、
  // 開いたままのタイルが持ち主を見失うため (タイルは一覧から消えた worktree でも最後の
  // 内容で描き続けるので、外さないとアーカイブ済みの repo を操作できてしまう)。
  // 外したタイルは取っておく: アーカイブを解除して worktree を開けば、開いていたファイルも
  // 未保存の編集もそのまま戻る。
  // (setRepoArchived 自体は成功しても needsRefresh を返さない — アーカイブへの変換はローカルの
  // applyRepoMeta だけで完結する — ので、閉じたあとの再描画のために refresh() をここで呼ぶ)。
  const archiveRepo = async (repo: ActiveRepo) => {
    const hasBusyAgent = repo.worktrees.some((wt) => {
      const status = agentStatusOf(wt);
      return status === 'busy' || status === 'waiting';
    });
    if (hasBusyAgent) {
      const ok = await confirmDialog({
        title: t('sidebar.archiveRepoTitle'),
        message: t('sidebar.archiveBusyMessage'),
        confirmLabel: t('sidebar.archive'),
      });
      if (!ok) return;
    }
    const wasOpen = allLeaves(getDoc()).some(tilesOf(repo));
    parkTilesWhere(tilesOf(repo));
    const ok = await setRepoArchived(repo.id, true);
    if (ok && wasOpen) await refresh();
  };

  // setRepoArchived(id, false) は needsRefresh を内部で処理する (archived→active は
  // git データが要るため store 側が refresh() まで済ませる)。ここで追加の refresh() は不要。
  const unarchiveRepo = async (repo: ArchivedRepo) => {
    await setRepoArchived(repo.id, false);
  };

  // ---- グループの操作 -----------------------------------------------------------

  const promptGroupName = (title: string, confirmLabel: string, defaultValue?: string) =>
    promptDialog({
      title,
      message: t('sidebar.groupNameMessage'),
      defaultValue,
      placeholder: 'Work',
      confirmLabel,
    });

  const addGroup = async (): Promise<RepoGroup | null> => {
    const name = await promptGroupName(t('sidebar.newGroup'), t('sidebar.create'));
    return name ? createGroup(name) : null;
  };

  const renameGroupFlow = async (group: RepoGroup) => {
    const name = await promptGroupName(t('sidebar.renameGroup'), t('sidebar.rename'), group.name);
    if (name && name !== group.name) await renameGroup(group.id, name);
  };

  const deleteGroupFlow = async (group: RepoGroup, memberCount: number) => {
    const ok = await confirmDialog({
      title: t('sidebar.deleteGroup'),
      message: t('sidebar.deleteGroupMessage', { name: group.name, n: memberCount }),
      confirmLabel: t('common.remove'),
    });
    if (!ok) return;
    if (!(await deleteGroup(group.id))) return;
    // 消えたグループの開閉状態を残さない (localStorage に id が溜まり続けるのを防ぐ)
    setCollapsed((prev) => {
      const key = groupSectionKey(group.id);
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      saveCollapsed(next);
      return next;
    });
  };

  // await をまたぐ呼び出し (新しいグループを作ってから移動) もあるので、クロージャーの
  // repos/groups ではなくストアの現在値で計画を立てる。
  const moveToGroup = (repoId: string, groupId: string | null) => {
    const state = useDeck.getState();
    const plan = planGroupChange(state.repos, state.groups, repoId, groupId);
    if (plan) void reorderRepos(plan.order, plan.move);
  };

  const moveToNewGroup = async (repoId: string) => {
    const group = await addGroup();
    if (group) moveToGroup(repoId, group.id);
  };

  // ---- メニュー -----------------------------------------------------------------

  const openMenu = (e: MouseEvent, target: MenuTarget) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, target });
  };

  const repoMenuItems = (repo: Repo): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    // アーカイブ済み行では「ピン留め」を出さない。ArchivedRepo.pinned は常に false なので
    // ラベルは常に「ピン留め」になり、押すと applyFlags の相互排他で archived が落ちて
    // アクティブ+ピン留めとして無言で復活してしまう。disabled ではなく非表示にする:
    // これは「今は実行できない操作」(上へ/下へ移動の端のような)ではなく「この行の文脈に
    // 存在しない操作」なので、グレーアウトだと理由が伝わらずかえって紛らわしい。
    if (isActive(repo)) {
      items.push({
        label: repo.pinned ? t('sidebar.unpin') : t('sidebar.pin'),
        icon: 'pin',
        onClick: () => void setRepoPinned(repo.id, !repo.pinned),
      });
    }
    items.push({
      label: isArchived(repo) ? t('sidebar.unarchive') : t('sidebar.archive'),
      icon: 'archive',
      onClick: () => void (isArchived(repo) ? unarchiveRepo(repo) : archiveRepo(repo)),
    });
    // グループの付け替えも同じ理由でアクティブな repo にだけ出す (アーカイブ中は所属が見えない)。
    if (isActive(repo)) {
      const current = groups.some((g) => g.id === repo.group) ? repo.group : null;
      items.push({ separator: true });
      if (groups.length > 0) {
        items.push({
          label: t('sidebar.moveToGroup'),
          icon: 'folder',
          children: [
            ...groups.map(
              (g): ContextMenuItem => ({
                label: g.name,
                icon: g.id === current ? 'check' : 'blank',
                disabled: g.id === current,
                onClick: () => moveToGroup(repo.id, g.id),
              }),
            ),
            { separator: true },
            {
              label: t('sidebar.moveToNewGroup'),
              icon: 'new-folder',
              onClick: () => void moveToNewGroup(repo.id),
            },
          ],
        });
        if (current) {
          items.push({
            label: t('sidebar.removeFromGroup'),
            icon: 'close',
            onClick: () => moveToGroup(repo.id, null),
          });
        }
      } else {
        items.push({
          label: t('sidebar.moveToNewGroup'),
          icon: 'new-folder',
          onClick: () => void moveToNewGroup(repo.id),
        });
      }
    }
    items.push(
      { separator: true },
      {
        label: t('sidebar.moveUp'),
        icon: 'arrow-up',
        disabled: moveByOffset(repos, repo.id, -1, groups) === null,
        onClick: () => {
          const order = moveByOffset(repos, repo.id, -1, groups);
          if (order) void reorderRepos(order);
        },
      },
      {
        label: t('sidebar.moveDown'),
        icon: 'arrow-down',
        disabled: moveByOffset(repos, repo.id, 1, groups) === null,
        onClick: () => {
          const order = moveByOffset(repos, repo.id, 1, groups);
          if (order) void reorderRepos(order);
        },
      },
      { separator: true },
      {
        label: t('sidebar.removeFromDeck'),
        icon: 'trash',
        danger: true,
        onClick: () => void removeRepo(repo),
      },
    );
    return items;
  };

  const groupMenuItems = (group: RepoGroup): ContextMenuItem[] => {
    const up = moveGroupByOffset(groups, group.id, -1);
    const down = moveGroupByOffset(groups, group.id, 1);
    const memberCount = sections.groups.find((s) => s.group.id === group.id)?.repos.length ?? 0;
    return [
      { label: t('sidebar.renameGroup'), icon: 'edit', onClick: () => void renameGroupFlow(group) },
      {
        label: t('sidebar.moveUp'),
        icon: 'arrow-up',
        disabled: up === null,
        onClick: () => up && void reorderGroups(up),
      },
      {
        label: t('sidebar.moveDown'),
        icon: 'arrow-down',
        disabled: down === null,
        onClick: () => down && void reorderGroups(down),
      },
      { separator: true },
      {
        label: t('sidebar.deleteGroup'),
        icon: 'trash',
        danger: true,
        onClick: () => void deleteGroupFlow(group, memberCount),
      },
    ];
  };

  // メニューは id で持ち、開いている間も最新の repos/groups から引き直す
  // (ポーリングや他の操作で対象が消えたら、古い内容のまま残さず閉じた扱いにする)。
  const menuItems = (target: MenuTarget): ContextMenuItem[] | null => {
    if (target.kind === 'repo') {
      const repo = repos.find((r) => r.id === target.id);
      return repo ? repoMenuItems(repo) : null;
    }
    const group = groups.find((g) => g.id === target.id);
    return group ? groupMenuItems(group) : null;
  };
  const openMenuItems = menu ? menuItems(menu.target) : null;

  // ---- 描画 ---------------------------------------------------------------------
  // 以下の render* は JSX を返すだけの関数呼び出しで、コンポーネントではない
  // (内側でコンポーネントを定義すると再レンダーのたびに remount される)。

  const cardClassName = (repo: Repo, base: string): string => {
    let cls = base;
    if (dragState?.kind === 'repo' && dragState.id === repo.id) cls += ' dragging';
    if (indicator?.kind === 'repo' && indicator.id === repo.id) cls += ` drop-${indicator.position}`;
    return cls;
  };

  const dropIntoClass = (key: SectionKey): string =>
    indicator?.kind === 'section' && indicator.section === key ? ' drop-into' : '';

  // カード全体がドラッグの持ち手であり落とし先でもある (名前の行だけにしない)。
  // worktree 行のクリック・ボタンはそのまま効く。
  const renderActiveCard = (repo: ActiveRepo) => (
    <div
      key={repo.id}
      className={cardClassName(repo, `repo-card${focusedRepoId === repo.id ? ' has-active' : ''}`)}
      data-drop="repo"
      data-drop-id={repo.id}
      draggable
      onDragStart={(e) => startDrag(e, { kind: 'repo', id: repo.id })}
      onDragEnd={clearDrag}
      onContextMenu={(e) => openMenu(e, { kind: 'repo', id: repo.id })}
    >
      <div className="repo-row">
        <span className="repo-name" title={repo.path}>
          {repo.name}
        </span>
        <span className="repo-actions">
          {repo.gitMode === 'root' && (
            <button
              className="icon-btn"
              title={t('sidebar.addWorktree')}
              onClick={() => setWorktreeTarget(repo)}
            >
              ＋
            </button>
          )}
          <button
            className="icon-btn"
            title={t('sidebar.removeFromDeck')}
            onClick={() => void removeRepo(repo)}
          >
            ✕
          </button>
        </span>
      </div>
      {repo.error && <div className="repo-error">⚠ {repo.error}</div>}
      {repo.worktrees.map((wt) => {
        const active = focusedRoot === wt.path;
        const dirty =
          (wt.status?.staged ?? 0) + (wt.status?.unstaged ?? 0) + (wt.status?.untracked ?? 0);
        return (
          // クリック = タイルを開く (表示中のワークスペースに無ければ 1 枚並べ、あればそこへ
          // フォーカス)。ドラッグ = 好きな場所へ落として、新しいタイルを並べる (落とし先はタイル)
          <div
            key={wt.path}
            className={`wt-row ${active ? 'active' : ''} ${openPaths.has(wt.path) ? 'open' : ''} ${
              wsDragging?.root === wt.path ? 'dragging' : ''
            }`}
            onClick={() => openWorktreeTile({ repoId: repo.id, root: wt.path }, worktreeLabel(repo, wt))}
            title={`${wt.path}\n${t('workspace.rowHint')}`}
            draggable
            onDragStart={(e) => {
              // カードも draggable (repo の並べ替え)。行から始めたドラッグをそちらに拾わせない
              e.stopPropagation();
              // dragover 中は getData が読めない (protected mode) ため値は使わないが、
              // Firefox はデータ 0 個だとドラッグ自体を開始しない
              e.dataTransfer.setData(WORKSPACE_DRAG_MIME, wt.path);
              e.dataTransfer.effectAllowed = 'move';
              wsDragStart({ repoId: repo.id, root: wt.path });
            }}
            onDragEnd={wsDragEnd}
          >
            <StatusBadge status={agentStatus(wt)} dot />
            <span className="wt-branch">
              {repo.gitMode === 'none'
                ? t('common.noGit')
                : (wt.branch ?? t('common.detached', { head: wt.head }))}
              {repo.gitMode === 'root' && wt.isMain && <span className="wt-main-mark"> ●main</span>}
            </span>
            {dirty > 0 && <span className="wt-dirty">±{dirty}</span>}
            {!wt.isMain && (
              <button
                className="icon-btn wt-remove"
                title={t('sidebar.removeWorktree')}
                onClick={(e) => {
                  e.stopPropagation();
                  void removeWorktree(repo, wt.path);
                }}
              >
                ✕
              </button>
            )}
          </div>
        );
      })}
    </div>
  );

  // アーカイブ済み: 名前のみ。StatusBadge/ブランチ名/変更数/＋/worktree 行は描画しない。
  // クリックは no-op。並べ替えはアーカイブ欄の中でだけできる (planRepoMove が境界を弾く)。
  const renderArchivedCard = (repo: ArchivedRepo) => (
    <div
      key={repo.id}
      className={cardClassName(repo, 'repo-card repo-card-archived')}
      data-drop="repo"
      data-drop-id={repo.id}
      draggable
      onDragStart={(e) => startDrag(e, { kind: 'repo', id: repo.id })}
      onDragEnd={clearDrag}
      onContextMenu={(e) => openMenu(e, { kind: 'repo', id: repo.id })}
    >
      <div className="repo-row">
        <span className="repo-name" title={repo.path}>
          {repo.name}
        </span>
        <span className="repo-actions">
          <button
            className="icon-btn"
            title={t('sidebar.unarchive')}
            onClick={() => void unarchiveRepo(repo)}
          >
            ↺
          </button>
        </span>
      </div>
    </div>
  );

  // 閉じたグループの見出しに出す要約。中の worktree が見えなくなるので、入力待ち / 実行中の
  // エージェントがいることだけは見出しで分かるようにする (入力待ちを優先)。
  const summaryStatus = (members: ActiveRepo[]): AgentStatus | null => {
    let busy = false;
    for (const repo of members) {
      for (const wt of repo.worktrees) {
        const status = agentStatus(wt);
        if (status === 'waiting') return 'waiting';
        if (status === 'busy') busy = true;
      }
    }
    return busy ? 'busy' : null;
  };

  const toggleOnKey = (e: KeyboardEvent<HTMLDivElement>, key: SectionKey) => {
    if (e.target !== e.currentTarget) return; // 見出しの中のボタンで押された Enter/Space は奪わない
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    toggleSection(key);
  };

  /**
   * 開閉できるセクション (グループ / グループなし)。group を渡したときだけ、見出しを
   * ドラッグして並べ替えられ、右クリックと「…」でグループのメニューが開く。
   * 見出しは <button> にしない: Firefox は button の上からドラッグを開始できない。
   */
  const renderSection = (
    key: SectionKey,
    name: string,
    members: ActiveRepo[],
    group: RepoGroup | null,
  ) => {
    const isCollapsed = collapsed.has(key);
    const status = isCollapsed ? summaryStatus(members) : null;
    const holdsSelection = isCollapsed && members.some((r) => r.id === focusedRepoId);
    let blockClass = 'sidebar-section sidebar-group';
    if (group) {
      if (dragState?.kind === 'group' && dragState.id === group.id) blockClass += ' dragging';
      if (indicator?.kind === 'group' && indicator.id === group.id) {
        blockClass += ` drop-${indicator.position}`;
      }
    }
    return (
      <div key={key} className={blockClass} data-group-block={group?.id}>
        <div
          className={`sidebar-group-head${holdsSelection ? ' has-active' : ''}${dropIntoClass(key)}`}
          role="button"
          tabIndex={0}
          aria-expanded={!isCollapsed}
          data-drop="section"
          data-drop-id={key}
          draggable={group !== null}
          onDragStart={group ? (e) => startDrag(e, { kind: 'group', id: group.id }) : undefined}
          onDragEnd={group ? clearDrag : undefined}
          onClick={() => toggleSection(key)}
          onKeyDown={(e) => toggleOnKey(e, key)}
          onContextMenu={group ? (e) => openMenu(e, { kind: 'group', id: group.id }) : undefined}
        >
          <span className={`codicon codicon-chevron-${isCollapsed ? 'right' : 'down'}`} />
          <span className="sidebar-group-name" title={name}>
            {name}
          </span>
          {status && <StatusBadge status={status} dot />}
          <span className="sidebar-group-count">{members.length}</span>
          {group && (
            <button
              className="icon-btn sidebar-group-menu"
              title={t('sidebar.groupActions')}
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                setMenu({ x: rect.left, y: rect.bottom, target: { kind: 'group', id: group.id } });
              }}
            >
              <span className="codicon codicon-ellipsis" />
            </button>
          )}
        </div>
        {!isCollapsed && (
          <div className="sidebar-group-body">
            {members.length > 0 ? (
              members.map(renderActiveCard)
            ) : (
              <div
                className={`sidebar-group-empty${dropIntoClass(key)}`}
                data-drop="section"
                data-drop-id={key}
              >
                {t('sidebar.groupEmpty')}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  // ルートは <aside> ではなく <div>: P8-2 以降はランドマークとしての <aside> を
  // Rail が持ち、Sidebar はその中のリポジトリーナビ部分になった。
  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <span>{t('sidebar.repositories')}</span>
        <span className="sidebar-head-actions">
          <button className="icon-btn" onClick={() => void addGroup()} title={t('sidebar.newGroup')}>
            <span className="codicon codicon-new-folder" />
          </button>
          <button className="icon-btn" onClick={() => void addRepo()} title={t('sidebar.addRepo')}>
            ＋
          </button>
        </span>
      </div>
      <div
        className="sidebar-list"
        onDragEnter={handleListDrag}
        onDragOver={handleListDrag}
        onDragLeave={handleListLeave}
        onDrop={handleListDrop}
      >
        {repos.length === 0 && groups.length === 0 && (
          <div className="sidebar-empty">
            {t('sidebar.empty')
              .split('\n')
              .map((line, i) => (
                <span key={i}>
                  {i > 0 && <br />}
                  {line}
                </span>
              ))}
          </div>
        )}
        {sections.pinned.length > 0 && (
          <div className="sidebar-section">
            <div
              className={`sidebar-section-head${dropIntoClass(PINNED_SECTION)}`}
              data-drop="section"
              data-drop-id={PINNED_SECTION}
            >
              {t('sidebar.pinned')}
            </div>
            {sections.pinned.map(renderActiveCard)}
          </div>
        )}
        {sections.groups.map(({ group, repos: members }) =>
          renderSection(groupSectionKey(group.id), group.name, members, group),
        )}
        {/* グループが 1 つも無ければ従来どおり見出しなしで並べる。あれば「グループなし」として
            他のグループと同じ形 (開閉可) にする。0 件のときは出さない — 外すのはメニューから */}
        {sections.ungrouped.length > 0 &&
          (groups.length > 0 ? (
            renderSection(UNGROUPED_SECTION, t('sidebar.ungrouped'), sections.ungrouped, null)
          ) : (
            <div className={`sidebar-section${sections.pinned.length > 0 ? ' divider' : ''}`}>
              {sections.ungrouped.map(renderActiveCard)}
            </div>
          ))}
        {sections.archived.length > 0 && (
          <div className="sidebar-section sidebar-section-archived">
            <button
              className={`sidebar-section-head sidebar-section-toggle${dropIntoClass(ARCHIVED_SECTION)}`}
              data-drop="section"
              data-drop-id={ARCHIVED_SECTION}
              onClick={toggleArchivedOpen}
            >
              <span className={`codicon codicon-chevron-${archivedOpen ? 'down' : 'right'}`} />
              {t('sidebar.archived', { n: sections.archived.length })}
            </button>
            {archivedOpen && sections.archived.map(renderArchivedCard)}
          </div>
        )}
      </div>
      {worktreeTarget && (
        <AddWorktreeModal repo={worktreeTarget} onClose={() => setWorktreeTarget(null)} />
      )}
      {menu && openMenuItems && (
        <ContextMenu x={menu.x} y={menu.y} items={openMenuItems} onClose={() => setMenu(null)} />
      )}
      {dialog}
      {promptDlg}
    </div>
  );
}
