import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import fuzzysort from 'fuzzysort';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useT } from '../i18n';
import { searchWorkspaceSymbols, symbolIcon, type SymbolHit } from '../lsp/symbols';
import { getCachedFileList, refreshFileList, type QuickOpenTarget } from '../search/fileListCache';
import type { FilesTabHandle } from '../search/registry';
import { fileIcon } from './FileTree';

const LIMIT = 50;

interface Item {
  rel: string;
  nameIndexes?: readonly number[]; // highlight indexes within the basename
  pathIndexes?: readonly number[]; // highlight indexes within the full path
  open?: boolean; // currently open as an editor tab
}

function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

/** Wrap the characters at `indexes` in <mark>. */
function highlightIndexes(text: string, indexes: ReadonlySet<number>): ReactNode[] {
  if (indexes.size === 0) return [text];
  const parts: ReactNode[] = [];
  let plain = '';
  for (let i = 0; i < text.length; i++) {
    if (indexes.has(i)) {
      if (plain) {
        parts.push(plain);
        plain = '';
      }
      parts.push(
        <mark className="fuzzy-hl" key={i}>
          {text[i]}
        </mark>,
      );
    } else {
      plain += text[i];
    }
  }
  if (plain) parts.push(plain);
  return parts;
}

const SYMBOL_DEBOUNCE_MS = 150;

/**
 * Ctrl+P Quick Open: fuzzy file name search over the target worktree.
 * Stale-while-revalidate — the cached list renders instantly, a background
 * refetch swaps in fresh data.
 *
 * `#` 接頭辞はワークスペースのシンボル検索 (LSP `workspace/symbol`、VS Code と同じ流儀)。
 * ファイル一覧と違いキャッシュは持たず、入力を 150ms デバウンスして LS に投げる (tsgo は 1ms、
 * Roslyn は初回 4 秒・以後 30〜150ms)。
 */
export default function QuickOpenModal({
  target,
  onClose,
}: {
  target: FilesTabHandle;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [entry, setEntry] = useState(() => getCachedFileList(target.root));
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const symbolMode = query.startsWith('#');
  const symbolQuery = symbolMode ? query.slice(1).trim() : '';
  const [symbols, setSymbols] = useState<{ query: string; hits: SymbolHit[] } | null>(null);

  useEffect(() => {
    if (!symbolMode || !symbolQuery) {
      setSymbols(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void searchWorkspaceSymbols(target.root, symbolQuery).then((hits) => {
        if (alive) setSymbols({ query: symbolQuery, hits });
      });
    }, SYMBOL_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [symbolMode, symbolQuery, target.root]);

  useEffect(() => {
    let alive = true;
    refreshFileList(target.root)
      .then((e) => {
        if (alive) setEntry(e);
      })
      .catch(() => {
        // keep the stale list; opening a deleted file surfaces its own error
      });
    return () => {
      alive = false;
    };
  }, [target.root]);

  const items = useMemo<Item[]>(() => {
    const targets = entry?.targets ?? [];
    if (!query) {
      const open = target.getOpenTabPaths();
      const openSet = new Set(open);
      const rest = targets.filter((t) => !openSet.has(t.rel)).slice(0, Math.max(0, LIMIT - open.length));
      return [...open.map((rel) => ({ rel, open: true })), ...rest.map((t) => ({ rel: t.rel }))];
    }
    const results = fuzzysort.go<QuickOpenTarget>(query, targets, {
      keys: ['name', 'path'],
      limit: LIMIT,
      threshold: 0, // fuzzysort v4 の既定 .5 では略語クエリー (srvpty 等) が全滅するため v3 と同じ「一致すれば返す」に戻す
    });
    return results.map((r) => ({
      rel: r.obj.rel,
      nameIndexes: r[0]?.indexes ?? [],
      pathIndexes: r[1]?.indexes ?? [],
    }));
  }, [entry, query, target]);

  const symbolHits = symbolMode && symbols?.query === symbolQuery ? symbols.hits : [];
  // symbolHits ではなく symbols を見る: ファイル検索中の symbolHits は描画ごとに新しい [] で、↑↓ のたびに先頭へ戻していた
  useEffect(() => setSelected(0), [items, symbols]);

  useEffect(() => {
    listRef.current?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const openItem = (item: Item | undefined) => {
    if (!item) return;
    target.openFile(item.rel);
    onClose();
  };
  const openSymbol = (hit: SymbolHit | undefined) => {
    if (!hit) return;
    target.openAtLine(hit.path, hit.line, hit.column);
    onClose();
  };
  const count = symbolMode ? symbolHits.length : items.length;

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (count === 0) return;
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setSelected((s) => (s + delta + count) % count);
    } else if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return; // IME confirm
      if (symbolMode) openSymbol(symbolHits[selected]);
      else openItem(items[selected]);
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        // コマンドパレット風: 上部固定・パディングなし・角丸内にリストを収める
        className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[600px]"
      >
        <DialogTitle className="sr-only">{t('files.quickOpenTitle')}</DialogTitle>
        <input
          ref={inputRef}
          className="placeholder:text-muted-foreground h-11 w-full border-b bg-transparent px-4 text-sm outline-none"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('files.quickOpenPlaceholder')}
          autoFocus
          spellCheck={false}
        />
        <div className="max-h-[420px] overflow-y-auto p-1" ref={listRef}>
          {symbolMode && !symbolQuery && (
            <div className="text-muted-foreground py-6 text-center text-sm">{t('files.symbolSearchHint')}</div>
          )}
          {symbolMode && symbolQuery && symbols?.query !== symbolQuery && (
            <div className="text-muted-foreground py-6 text-center text-sm">{t('common.loading')}</div>
          )}
          {symbolMode && symbols?.query === symbolQuery && symbolHits.length === 0 && (
            <div className="text-muted-foreground py-6 text-center text-sm">{t('files.noSymbolsFound')}</div>
          )}
          {symbolMode &&
            symbolHits.map((hit, i) => (
              <div
                key={`${hit.path}:${hit.line}:${hit.column}:${hit.name}`}
                className={cn(
                  'flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm',
                  i === selected && 'bg-accent text-accent-foreground',
                )}
                onClick={() => openSymbol(hit)}
                onMouseEnter={() => setSelected(i)}
                title={`${hit.path}:${hit.line}`}
              >
                <span className={`codicon codicon-${symbolIcon(hit.kind)} shrink-0 text-[14px]!`} />
                <span className="shrink-0">{hit.name}</span>
                {hit.containerName && <span className="text-muted-foreground shrink-0 text-xs">{hit.containerName}</span>}
                <span className="text-muted-foreground truncate text-xs">
                  {hit.path}:{hit.line}
                </span>
              </div>
            ))}
          {!symbolMode && !entry && (
            <div className="text-muted-foreground py-6 text-center text-sm">{t('common.loading')}</div>
          )}
          {!symbolMode && entry && items.length === 0 && (
            <div className="text-muted-foreground py-6 text-center text-sm">
              {t('files.noFilesFound')}
            </div>
          )}
          {!symbolMode && items.map((item, i) => {
            const name = basename(item.rel);
            const dirLen = item.rel.length - name.length; // includes the trailing '/'
            const { icon, color } = fileIcon(name);
            // Path-key matches inside the basename portion fold into the name
            // highlights; the rest highlight the dim directory segment.
            const nameHl = new Set(item.nameIndexes ?? []);
            const dirHl = new Set<number>();
            for (const idx of item.pathIndexes ?? []) {
              if (idx >= dirLen) nameHl.add(idx - dirLen);
              else dirHl.add(idx);
            }
            return (
              <Fragment key={item.rel}>
                {!query && item.open && i === 0 && (
                  <div className="text-muted-foreground px-2 py-1.5 text-xs">
                    {t('files.openFilesSection')}
                  </div>
                )}
                {!query && !item.open && items[i - 1]?.open && (
                  <div className="text-muted-foreground px-2 py-1.5 text-xs">
                    {t('files.filesSection')}
                  </div>
                )}
                <div
                  className={cn(
                    'flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm',
                    i === selected && 'bg-accent text-accent-foreground',
                  )}
                  onClick={() => openItem(item)}
                  onMouseEnter={() => setSelected(i)}
                  title={item.rel}
                >
                  <span
                    className={`codicon codicon-${icon} shrink-0 text-[14px]!`}
                    style={{ color }}
                  />
                  <span className="shrink-0">{highlightIndexes(name, nameHl)}</span>
                  {dirLen > 0 && (
                    <span className="text-muted-foreground truncate text-xs">
                      {highlightIndexes(item.rel.slice(0, dirLen - 1), dirHl)}
                    </span>
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
