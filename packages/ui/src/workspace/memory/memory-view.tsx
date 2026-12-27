'use client';

import { useProjectMemoryLayer, useProjectMemoryPages } from '@kortix/sdk/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Skeleton } from '../../primitives/skeleton';
import { useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { MemoryEmpty } from './memory-empty';
import { MemoryAll, MemoryAllSkeleton } from './memory-all';
import { MemoryPageList, sortMemoryPages } from './memory-page-list';
import { MemoryPane } from './memory-pane';
import { MemoryReaderSkeleton } from './memory-reader';
import { MemoryNoteField } from './memory-note-field';

const SKELETON_PAGE_WIDTHS = ['w-3/5', 'w-4/5', 'w-1/2', 'w-2/3', 'w-2/5', 'w-3/4'] as const;

/** The open page, in the URL so a page can be linked (the thread's "Saved to memory · View" uses it). */
export const MEMORY_PAGE_PARAM = 'page';
/** Set with `page`: the page opens with its History beside it. */
export const MEMORY_HISTORY_PARAM = 'history';
/** `1`: the note field has the keyboard on arrival; the view then drops it. */
export const MEMORY_REMEMBER_PARAM = 'remember';

export interface MemoryViewProps {
  projectId: string;
  /** `company`, or the space id of a channel or DM. */
  layerKey: string;
  /** "#marketing", the DM's agent, or "Company": the copy's name for the layer. */
  place: string;
  /** Whether a note or an open page holds words that are not saved. */
  onDraftChange?: (hasDraft: boolean) => void;
}

/**
 * A layer's memory: the flat page list
 * on the left, the open page on the right (its History in a sheet beside
 * it; its body edited in place). A layer with no pages says what memory is
 * under the note field (`MemoryNoteField`). The same view serves a channel, a DM and the
 * Company page.
 */
export function MemoryView({ projectId, layerKey, place, onDraftChange }: MemoryViewProps) {
  const t = useTranslations('spaces.memory');
  const router = useUiRouter();
  const pathname = useUiPathname();
  const searchParams = useUiSearchParams();
  const layer = useProjectMemoryLayer(projectId, layerKey);
  const list = useProjectMemoryPages(projectId, layerKey);
  const [remembering] = useState(() => searchParams.get(MEMORY_REMEMBER_PARAM) === '1');
  // A note being typed and an open page's edit are one answer to the host.
  const drafts = useRef({ note: false, page: false });
  const onNoteDraft = useCallback((has: boolean) => {
    drafts.current.note = has;
    onDraftChange?.(has || drafts.current.page);
  }, [onDraftChange]);
  const onPageDraft = useCallback((has: boolean) => {
    drafts.current.page = has;
    onDraftChange?.(has || drafts.current.note);
  }, [onDraftChange]);
  // `?history=1` (the thread line's "open History") opens the page's History on arrival, once.
  const [historyFor, setHistoryFor] = useState(() =>
    searchParams.get(MEMORY_HISTORY_PARAM) ? searchParams.get(MEMORY_PAGE_PARAM) : null,
  );

  // A page this view just deleted (or whose creation it undid) leaves the list
  // at once, until the list refetches (an Undo may bring it back after that).
  const [gone, setGone] = useState<{ pageId: string; list: unknown } | null>(null);
  const pages = useMemo(() => {
    const all = list.data ?? [];
    return sortMemoryPages(gone && gone.list === list.data ? all.filter((page) => page.page_id !== gone.pageId) : all);
  }, [list.data, gone]);
  const requested = searchParams.get(MEMORY_PAGE_PARAM);
  const explicit = useMemo(
    () => (requested ? pages.find((page) => page.page_id === requested) : undefined),
    [pages, requested],
  );
  // No page in the URL (or one that is gone): the All view.
  const selected = explicit;

  const setPage = useCallback(
    (pageId: string | null) => {
      setHistoryFor(null);
      const params = new URLSearchParams(searchParams.toString());
      if (pageId) params.set(MEMORY_PAGE_PARAM, pageId);
      else params.delete(MEMORY_PAGE_PARAM);
      params.delete(MEMORY_HISTORY_PARAM);
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [searchParams, pathname, router],
  );
  const handleBack = useCallback(() => setPage(null), [setPage]);

  const focusRemember = searchParams.get(MEMORY_REMEMBER_PARAM) === '1';
  const loaded = !!layer.data && !!list.data;
  useEffect(() => {
    if (!focusRemember || !loaded) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete(MEMORY_REMEMBER_PARAM);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [focusRemember, loaded, pathname, router, searchParams]);

  if ((layer.isError && !layer.data) || (list.isError && !list.data)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-5 py-16">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button
              variant="outline"
              onClick={() => {
                void layer.refetch();
                void list.refetch();
              }}
            >
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!layer.data || !list.data) {
    // First load: a ghost of the list and the reader at their real line boxes, so nothing moves when the data lands.
    return (
      // Shown after 150 ms: a load faster than that draws no skeleton at all.
      <div
        aria-busy
        className="@container/memory animate-in fade-in-0 fill-mode-backwards flex min-h-0 w-full min-w-0 flex-1 delay-150 motion-reduce:animate-none"
      >
        <div
          className={cn(
            'flex w-72 shrink-0 flex-col border-r px-3.5 pt-5 pb-4 @max-md/memory:w-full',
            requested && '@max-md/memory:hidden',
          )}
        >
          <div className="mb-1.5 flex h-8 shrink-0 items-center justify-between pr-1 pl-2">
            <div className="text-xs">
              <Skeleton className="inline-block h-2.5 w-12 rounded-md py-0 align-middle" />
            </div>
            <div className="flex size-6 items-center justify-center">
              <Skeleton className="size-3.5 rounded-md py-0" />
            </div>
          </div>
          {SKELETON_PAGE_WIDTHS.map((width) => (
            <div key={width} className="flex h-8 shrink-0 items-center px-2 text-sm">
              <Skeleton className={cn('inline-block h-3 rounded-md py-0', width)} />
            </div>
          ))}
        </div>
        {requested ? <MemoryReaderSkeleton /> : <MemoryAllSkeleton className="@max-md/memory:hidden" />}
      </div>
    );
  }

  const canWrite = layer.data.can_write && !layer.data.read_only;
  const kind = layer.data.scope;
  // One field, in one place: above the empty memory and above the pages alike.
  const noteField = canWrite ? (
    <MemoryNoteField
      key="note"
      projectId={projectId}
      layerKey={layerKey}
      place={place}
      autoFocus={remembering}
      onDraftChange={onNoteDraft}
      className="shrink-0 border-b px-5 py-3"
    />
  ) : null;

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col">
      {noteField}
      {pages.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <MemoryEmpty projectId={projectId} kind={kind} place={place} />
        </div>
      ) : (
    <div className="@container/memory flex min-h-0 w-full min-w-0 flex-1">
      {/* Too narrow for both: the list, until a page is opened; then the page, with a way back. */}
      <MemoryPageList
        projectId={projectId}
        layerKey={layerKey}
        pages={pages}
        selectedId={selected?.page_id ?? null}
        onSelect={setPage}
        companyLink={layerKey !== 'company'}
        className={cn('@max-md/memory:w-full', explicit && '@max-md/memory:hidden')}
      />
      {selected ? (
        <MemoryPane
          key={selected.page_id}
          projectId={projectId}
          summary={selected}
          pages={pages}
          historyOpen={historyFor === selected.page_id}
          onSelectPage={setPage}
          onBack={handleBack}
          onDraftChange={onPageDraft}
          onRemoved={() => {
            setGone({ pageId: selected.page_id, list: list.data });
            setPage(null);
          }}
          className="min-w-0 flex-1"
        />
      ) : (
        <MemoryAll kind={kind} place={place} pages={pages} onSelect={setPage} className="@max-md/memory:hidden" />
      )}
    </div>
      )}
    </div>
  );
}
