'use client';

import { ApiError, type ProjectMemoryPageSummary } from '@kortix/sdk';
import {
  useProjectMemoryLayer,
  useProjectMemoryPage,
  useProjectMemoryPages,
  useProjectMemorySearch,
  useUpdateProjectMemoryPage,
} from '@kortix/sdk/react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { useDebounce } from '../../internal/hooks/use-debounced-value';
import { relativeTime } from '../../internal/lib/relative-time';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { ErrorState } from '../../primitives/error-state';
import { ExpandableSearch } from '../../primitives/expandable-search';
import Loading from '../../primitives/loading';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, undoToast } from '../../primitives/toast';
import { MemoryEmpty } from './memory-empty';
import { MemoryNoteField } from './memory-note-field';
import { MemoryPane } from './memory-pane';
import { MemoryReaderSkeleton } from './memory-reader';
import { type MemoryNote, noteTime, readNotes, withNote, withNoteText, withoutNote } from './note-lines';

/** A row of the list: a page, or one note of `Notes.md`. */
interface Item {
  id: string;
  page: ProjectMemoryPageSummary;
  note?: MemoryNote;
  at: number;
}

/** A note's words without their Markdown marks, for its one line in the list. */
const plain = (text: string) =>
  text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`~]+/g, '').trim() || text;

/** `Notes.md`, the page the note field appends to. */
const isNotesPage = (page: ProjectMemoryPageSummary) => page.type === 'note' && /(^|\/)notes\.md$/i.test(page.path);

/**
 * Every page and every note as one list, newest first. A note knows only its
 * day, so it stands at that day's end, and never after its page last changed.
 */
export function memoryItems(pages: readonly ProjectMemoryPageSummary[], notes: readonly MemoryNote[] | null, notesPageId: string | undefined): Item[] {
  const items = pages.flatMap((page): Item[] => {
    const at = Date.parse(page.updated_at);
    if (page.page_id !== notesPageId || !notes) return [{ id: page.page_id, page, at }];
    // The last line is the newest: it leads the notes of its day.
    return [...notes].reverse().map((note) => ({
      id: `note:${note.id}`,
      page,
      note,
      at: note.date ? Math.min(at, Date.parse(`${note.date}T23:59:59Z`)) : at,
    }));
  });
  return items.sort((a, b) => b.at - a.at);
}

/**
 * A memory in a settings pane: the list on the left, the open memory on the
 * right, the newest already open. Each note is its own row. With one memory
 * there is nothing to list, so it takes the pane. A pane too narrow for both
 * shows the list, then the open memory with a way back.
 */
export function MemorySplitView({
  projectId,
  layerKey,
  place,
  title,
  description,
  inDialog = false,
  onDraftChange,
}: {
  projectId: string;
  layerKey: string;
  /** The agent's name. */
  place: string;
  title: string;
  /** Who shares this memory, in a few words. */
  description: string;
  /** Under a dialog's close button: the list's divider runs up beside it. */
  inDialog?: boolean;
  /** Whether a note or an open page holds words that are not saved. */
  onDraftChange?: (hasDraft: boolean) => void;
}) {
  const t = useTranslations('spaces.memory');
  const tDialog = useTranslations('agentSettings.dialog');
  const layer = useProjectMemoryLayer(projectId, layerKey);
  const list = useProjectMemoryPages(projectId, layerKey);

  // A page just deleted leaves the list at once, until the list refetches.
  const [gone, setGone] = useState<{ pageId: string; list: unknown } | null>(null);
  const pages = useMemo(() => {
    const all = list.data ?? [];
    return gone && gone.list === list.data ? all.filter((page) => page.page_id !== gone.pageId) : all;
  }, [list.data, gone]);

  const notesPage = pages.find(isNotesPage);
  const notesRead = useProjectMemoryPage(projectId, notesPage?.page_id);
  const notesBody = notesRead.data?.body;
  const notes = useMemo(() => (notesBody === undefined ? null : readNotes(notesBody)), [notesBody]);
  // The notes come with their page's body: until then nothing is opened in their place.
  const settled = !notesPage || notesRead.data !== undefined || notesRead.isError;
  // So does a note, until its page's body changes.
  const [removing, setRemoving] = useState<{ id: string; body: string | undefined } | null>(null);
  const items = useMemo(() => {
    const all = memoryItems(settled ? pages : pages.filter((page) => !isNotesPage(page)), notes, notesPage?.page_id);
    return removing && removing.body === notesBody ? all.filter((item) => item.id !== removing.id) : all;
  }, [pages, notes, notesPage?.page_id, settled, removing, notesBody]);

  // The open row is kept by id, so a memory that changes elsewhere never swaps the page being read.
  const [openId, setOpenId] = useState<string | null>(null);
  // A note's id is its words: an edit moves the open row to the new ones.
  const [renamed, setRenamed] = useState<{ from: string; to: string; key: string } | null>(null);
  const held =
    items.find((item) => item.id === openId) ??
    (renamed?.from === openId ? items.find((item) => item.id === renamed.to) : undefined);
  const current = held ?? (settled ? items[0] : undefined);
  if (current && current.id !== openId) setOpenId(current.id);
  // Too narrow for both: whether the open memory covers the list.
  const [reading, setReading] = useState(false);
  const deleting = useRef(false);

  // Opening, going back and deleting can hide the control that did it: the keyboard goes on from the open row, or from the way back.
  const root = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  // Before paint: once the browser drops the focus, a dialog around this pane takes it.
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const shown = (element: Element | null | undefined): element is HTMLElement => element instanceof HTMLElement && element.offsetParent !== null;
    if (shown(document.activeElement) && root.current?.contains(document.activeElement)) return;
    const row = root.current?.querySelector('nav [aria-current="true"]');
    const target = shown(row) ? row : root.current?.querySelector('[data-memory-back]');
    if (shown(target)) target.focus({ preventScroll: true });
  }, [reading, current?.id]);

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

  const update = useUpdateProjectMemoryPage(projectId);
  // Undo runs after later renders: it writes on the newest version.
  const latestNotes = useRef(notesRead.data);
  useEffect(() => {
    latestNotes.current = notesRead.data;
  });
  // A note is one line of a page others append to: when the page moved on, the change is made again on the newest one.
  const writeNotes = async (change: (body: string) => string | null) => {
    let conflict: unknown;
    for (;;) {
      const page = latestNotes.current;
      const body = page ? change(page.body) : null;
      // The note itself is gone.
      if (!page || body === null) throw conflict ?? new Error('note not found');
      try {
        return await update.mutateAsync({ pageId: page.page_id, input: { base_version: page.version_no, body } });
      } catch (error) {
        if (conflict || !(error instanceof ApiError) || error.code !== 'version_conflict') throw error;
        conflict = error;
        latestNotes.current = (await notesRead.refetch()).data;
      }
    }
  };
  const removeNote = (note: MemoryNote) => {
    // One at a time: a second delete must not take the next line that reads the same.
    if (deleting.current) return;
    deleting.current = true;
    const id = `note:${note.id}`;
    setRemoving({ id, body: notesBody });
    setReading(false);
    refocus.current = true;
    void writeNotes((body) => withoutNote(body, note)).then(
      () => {
        deleting.current = false;
        undoToast(t('noteDeleted'), {
          undoLabel: t('undo'),
          onUndo: () => {
            // The body comes back as it was: the row must not stay hidden.
            setRemoving(null);
            void writeNotes((body) => withNote(body, note)).then(
              () => setOpenId(id),
              () => errorToast(t('remember.status.failed')),
            );
          },
        });
      },
      () => {
        deleting.current = false;
        setRemoving(null);
        setOpenId(id);
        errorToast(t('noteDeleteFailed'));
      },
    );
  };

  const [query, setQuery] = useState('');

  // Another memory replaces the open one, and an unsaved edit with it: ask first.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const leave = (go: () => void) => (drafts.current.page ? setLeaving(() => go) : go());
  // An edited note stays the same pane, so its focus is not lost with it.
  const paneKey = current && renamed?.to === current.id ? renamed.key : (current?.id ?? '');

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

  const loading = !layer.data || !list.data || (!settled && items.length === 0);
  const canWrite = !!layer.data && layer.data.can_write && !layer.data.read_only;
  // One tree in both shapes, so the note field keeps its words and the caret when the second memory arrives.
  const split = loading || items.length > 1;

  return (
    <div ref={root} className={cn('@container/memory flex min-h-0 w-full min-w-0 flex-1', !split && 'flex-col', inDialog && split && '-mt-12')}>
      <div
        className={cn(
          'flex shrink-0 flex-col',
          split
            ? 'w-80 border-r @max-2xl/memory:w-full @max-2xl/memory:border-r-0'
            : ONE_COLUMN,
          split && reading && '@max-2xl/memory:hidden',
        )}
      >
        <div className={cn('flex shrink-0 flex-col gap-3', split ? 'px-4 pt-4 pb-3' : 'pt-2 pb-6')}>
          <header className="flex flex-col gap-1">
            <div className={cn(OUTSET, 'group/head flex h-8 items-center justify-between gap-2', inDialog && split && 'md:@max-2xl/memory:pr-12.5')}>
              {/* An open search takes the title's place: the column is too narrow for both. */}
              <h2
                className={cn(
                  'text-foreground min-w-0 truncate pl-2.5 group-has-[input]/head:sr-only',
                  // A capital this size starts 1px further in than the small text under it.
                  split ? '-ml-px text-base font-medium' : 'text-xl',
                )}
              >
                {title}
              </h2>
              {items.length > 1 ? (
                <ExpandableSearch
                  value={query}
                  onValueChange={setQuery}
                  label={t('search')}
                  // The magnifier starts where the words under it start, the × ends where the dates end.
                  className="w-full **:data-[slot=input-group-search-clear]:right-1 **:data-[slot=input-group-search-icon]:left-2.25"
                  inputClassName="pl-8"
                />
              ) : null}
            </div>
            <p className={cn('text-muted-foreground text-pretty', split ? 'text-xs' : 'text-sm')}>{description}</p>
          </header>
          {canWrite ? (
            <MemoryNoteField
              projectId={projectId}
              layerKey={layerKey}
              place={place}
              onDraftChange={onNoteDraft}
              className={OUTSET}
            />
          ) : layer.data ? null : (
            <div className={cn(OUTSET, LATE)}>
              {/* The note box: two lines, then Save. */}
              <Skeleton className="h-24.75 rounded-lg" />
            </div>
          )}
        </div>
        {loading ? (
          <ListSkeleton />
        ) : split ? (
          <MemoryList
            projectId={projectId}
            layerKey={layerKey}
            items={items}
            query={query}
            openId={current?.id ?? null}
            onOpen={(id) => {
              const open = () => {
                refocus.current = true;
                setOpenId(id);
                setReading(true);
              };
              if (id === current?.id) open();
              else leave(open);
            }}
          />
        ) : null}
      </div>
      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col',
          split ? 'px-4 pt-14 @max-2xl/memory:pt-4 md:px-10 @max-2xl/memory:md:px-4' : ONE_COLUMN,
          split && !reading && '@max-2xl/memory:hidden',
        )}
      >
        {current ? (
          <MemoryPane
            key={paneKey}
            projectId={projectId}
            summary={current.page}
            pages={pages}
            quiet
            note={
              current.note && {
                line: current.note,
                onSave: (text) =>
                  writeNotes((body) => {
                    const next = withNoteText(body, current.note!, text);
                    if (next) setRenamed({ from: current.id, to: `note:${next.id}`, key: paneKey });
                    return next && next.body;
                  }),
                onDelete: () => removeNote(current.note!),
              }
            }
            onSelectPage={(pageId) => leave(() => setOpenId(pageId))}
            onBack={() => {
              refocus.current = true;
              setReading(false);
            }}
            onDraftChange={onPageDraft}
            onRemoved={() => {
              refocus.current = true;
              setGone({ pageId: current.page.page_id, list: list.data });
              setReading(false);
            }}
            className="min-h-0 flex-1"
          />
        ) : layer.data && list.data && settled ? (
          <MemoryEmpty projectId={projectId} kind={layer.data.scope} place={place} inSettings />
        ) : (
          <MemoryReaderSkeleton quiet className={LATE} />
        )}
      </div>
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => (open ? undefined : setLeaving(null))}
        title={tDialog('discardTitle')}
        description={tDialog('discardDescription', { name: current && !current.note ? current.page.title : title })}
        confirmLabel={tDialog('discard')}
        confirmVariant="destructive"
        onConfirm={() => {
          leaving?.();
          setLeaving(null);
        }}
      />
    </div>
  );
}

/** The rows. A search keeps the ones it finds: words in view at once, a page's full text from the server. */
function MemoryList({
  projectId,
  layerKey,
  items,
  query,
  openId,
  onOpen,
}: {
  projectId: string;
  layerKey: string;
  items: readonly Item[];
  query: string;
  openId: string | null;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations('spaces.memory');
  const locale = useLocale();
  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  const debounced = useDebounce(trimmed, 250);
  const search = useProjectMemorySearch(projectId, { q: debounced, layer: layerKey }, { enabled: trimmed.length >= 2 });
  // Hits of an older query stay in the cache's answer while the next loads: they are not this query's.
  const answered = trimmed.length < 2 || (debounced === trimmed && !search.isPlaceholderData && !search.isPending);
  const hits = new Set(answered && trimmed.length >= 2 ? search.data?.hits.map((hit) => hit.page_id) : []);
  const shown = !needle
    ? items
    : items.filter(({ page, note }) =>
        note
          ? note.text.toLowerCase().includes(needle)
          : `${page.title}\n${page.excerpt}`.toLowerCase().includes(needle) || hits.has(page.page_id),
      );

  let nothing: ReactNode = null;
  if (shown.length === 0) {
    nothing = search.isError && trimmed.length >= 2 ? (
      <ErrorState
        size="sm"
        title={t('searchError')}
        action={
          <Button variant="outline" onClick={() => search.refetch()}>
            {t('retry')}
          </Button>
        }
      />
    ) : answered ? (
      <p className="text-muted-foreground px-4 py-2 text-sm [overflow-wrap:anywhere]">{t('noMatches', { query: trimmed })}</p>
    ) : (
      <div className="flex justify-center py-8">
        <Loading className="size-4 shrink-0" />
      </div>
    );
  }

  return (
    <nav aria-label={t('pagesLabel')} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain pb-4">
      {nothing ?? (
        <ul className="flex flex-col gap-px px-1.5">
          {shown.map(({ id, page, note }) => {
            const open = id === openId;
            return (
              <li key={id}>
                <button
                  type="button"
                  aria-current={open ? 'true' : undefined}
                  onClick={() => onOpen(id)}
                  className={cn(
                    'focus-visible:ring-ring flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset',
                    // Too narrow for both: no page is open beside the list, so no row is marked.
                    open ? 'bg-active @max-2xl/memory:bg-transparent' : 'hover:bg-hover',
                  )}
                >
                  <span className="flex w-full items-baseline gap-3">
                    <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{note ? plain(note.text) : page.title}</span>
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                      {note?.date ? noteTime(note.date, locale) : relativeTime(page.updated_at, locale)}
                    </span>
                  </span>
                  {!note && page.excerpt ? <span className="text-muted-foreground w-full truncate text-xs">{page.excerpt}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}

/**
 * The column has two edges. Words stand on the inner one: the title, the
 * description, a note's words, a row's. What is drawn around words (the search,
 * the note box, a row's highlight) stands `px-2.5` outside it.
 */
const OUTSET = '-mx-2.5';
/** The page's own measure (`max-w-2xl` in `MemoryReader`) with the pane's padding around it. */
const ONE_COLUMN = 'mx-auto w-full max-w-[calc(var(--container-2xl)+var(--spacing)*16)] px-4 md:px-8';
/** A placeholder shows after 150 ms: a faster load draws none. */
const LATE = 'animate-in fade-in-0 fill-mode-backwards delay-150';
const SKELETON_WIDTHS = ['w-3/5', 'w-2/5', 'w-1/2', 'w-2/3', 'w-2/5'] as const;

/** The rows' own line boxes. */
function ListSkeleton() {
  return (
    <div aria-busy className={cn('flex flex-col gap-px px-1.5', LATE)}>
      {SKELETON_WIDTHS.map((width, index) => (
        <div key={index} className="flex flex-col gap-0.5 px-2.5 py-2">
          <div className="text-sm">
            <Skeleton className={cn('inline-block h-3 rounded-md py-0 align-middle', width)} />
          </div>
          <div className="text-xs">
            <Skeleton className="inline-block h-2.5 w-11/12 rounded-md py-0 align-middle" />
          </div>
        </div>
      ))}
    </div>
  );
}
