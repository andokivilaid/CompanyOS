'use client';

import type { ProjectMemoryPage, ProjectMemoryPageSummary, ProjectMemoryVersion } from '@kortix/sdk';
import { useDeleteProjectMemoryPage } from '@kortix/sdk/react';
import { CaretLeftIcon, ClockCounterClockwiseIcon, DotsThreeIcon, PencilSimpleIcon, TrashIcon } from '@phosphor-icons/react';
import { lazy, type RefObject, Suspense, useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import { InlineMeta } from '../../primitives/inline-meta';
import { Alert, AlertActions, AlertContent, AlertDescription, AlertMedia, AlertTitle } from '../../primitives/alert';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { cn } from '../../lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { hasMemoryAuthor, useMemoryAuthorName } from './memory-labels';
import { useMemoryVersions, useRestoreMemoryVersion } from './memory-history';
import { type MemoryNote, noteTime } from './note-lines';
import { SourceList } from './source-mark';

const MemoryBody = lazy(() => import('./memory-body').then((m) => ({ default: m.MemoryBody })));

/** The reader's three quiet bordered buttons: Edit, History, Delete. */
const ACTION = 'text-muted-foreground hover:text-foreground font-normal';

/**
 * One page, across the reader's width: the title and "Updated 2h ago by
 * Writer" top left, Edit · History · Delete top right, then the body with its
 * source numbers, the numbered sources and the related pages. `editor`
 * replaces the body while it is edited (the buttons hide; Cancel and Save sit
 * under it). Delete asks once and deletes for good. The header draws from
 * the list's summary at once; the body arrives with the page. `previewId`
 * (a version picked in History) shows that version instead, read-only, under
 * a bar with "Restore this version" and "Back to current" (Esc). Where the
 * History sheet covers the reader (a narrow container), Preview closes the
 * sheet first, so the version shows here; History reopens it on that version.
 * `quiet` (`MemorySplitView`) keeps Edit and folds History and Delete into ⋯;
 * `note` shows one line of the page as if it were the page.
 */
export function MemoryReader({
  projectId,
  summary,
  page,
  pageError,
  pages,
  editing,
  editorRun,
  onRetry,
  onSelectPage,
  onBack,
  onEdit,
  onHistory,
  onEditDone,
  onReload,
  onDraftChange,
  onRemoved,
  previewId = null,
  previewFocus = false,
  onPreviewEnd,
  quiet = false,
  note,
  historyRef,
}: {
  projectId: string;
  summary: ProjectMemoryPageSummary;
  page: ProjectMemoryPage | undefined;
  pageError: boolean;
  /** The layer's pages: where a relative link in the body goes. */
  pages: readonly ProjectMemoryPageSummary[];
  /** The body is being edited in place. */
  editing: boolean;
  /** Bumped by the editor's Reload: a fresh body on the newest version. */
  editorRun: number;
  onRetry: () => void;
  onSelectPage: (pageId: string) => void;
  /** Back to the list, on a container too narrow to show both. */
  onBack: () => void;
  onEdit: () => void;
  onHistory: () => void;
  /** Editing ended: saved or cancelled. */
  onEditDone: () => void;
  /** Reload after `version_conflict`. */
  onReload: () => void;
  /** Whether the open page holds an edit that is not saved. */
  onDraftChange?: (hasDraft: boolean) => void;
  /** The page is gone: leave it. */
  onRemoved: () => void;
  /** A version picked in History to preview; null: the current page. */
  previewId?: string | null;
  /**
   * The preview replaced a History sheet that covered the reader: focus goes
   * to "Back to current", and back to History when the preview ends.
   */
  previewFocus?: boolean;
  /** Back to the current page. */
  onPreviewEnd?: () => void;
  quiet?: boolean;
  /** One note of the page: its edit and its delete change that line only. */
  note?: { line: MemoryNote; onSave: (text: string) => Promise<unknown>; onDelete: () => void };
  /** The control that opens History: focus returns to it. */
  historyRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('spaces.memory');
  const locale = useLocale();
  const authorName = useMemoryAuthorName();
  const remove = useDeleteProjectMemoryPage(projectId);
  const [deleting, setDeleting] = useState(false);
  const { versions } = useMemoryVersions(projectId, previewId && page ? page.page_id : undefined);
  const preview = (previewId && versions.find((version) => version.version_id === previewId)) || null;
  const focusedPreview = useRef(false);
  useEffect(() => {
    if (preview && previewFocus) focusedPreview.current = true;
    else if (!preview && focusedPreview.current) {
      focusedPreview.current = false;
      historyRef.current?.focus({ preventScroll: true });
    }
  }, [preview, previewFocus, historyRef]);
  // Saved or cancelled: the keyboard goes on from where the edit began.
  const editRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);

  const confirmDelete = () =>
    remove.mutate(summary.page_id, {
      onSuccess: () => {
        setDeleting(false);
        onRemoved();
        successToast(t('deleted'));
      },
      onError: () => errorToast(t('deleteFailed')),
    });

  const updated = hasMemoryAuthor(summary.updated_by)
    ? t('updated', { time: relativeTime(summary.updated_at, locale), author: authorName(summary.updated_by) })
    : t('updatedAt', { time: relativeTime(summary.updated_at, locale) });
  const title = preview ? preview.snapshot.title : summary.title;
  // Where `MemoryBody` starts its first line.
  const bodyTop = note ? 'pt-2' : quiet ? 'pt-6' : 'pt-8';
  const actionsHidden = { 'aria-hidden': editing || undefined, inert: editing || undefined };

  return (
    <div className="@container/reader min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <article
        className={cn(
          'flex flex-col',
          quiet ? 'mx-auto w-full max-w-2xl pb-10' : 'px-6 py-8 @2xl/reader:px-16 @2xl/reader:py-10',
        )}
      >
        <Button
          variant="ghost"
          className={cn(
            'text-muted-foreground -ml-2 self-start',
            quiet ? 'mb-3 @2xl/memory:hidden' : 'mb-4 @md/memory:hidden',
          )}
          data-memory-back
          onClick={onBack}
        >
          <CaretLeftIcon aria-hidden />
          {t(quiet ? 'back' : 'allPages')}
        </Button>
        {preview && page ? <PreviewBar projectId={projectId} page={page} version={preview} focus={previewFocus} onEnd={onPreviewEnd} /> : null}
        {quiet ? (
          <header className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-1.5">
              {note ? (
                <InlineMeta className="min-h-8 flex-nowrap [&>*:nth-child(2)]:shrink-0">
                  {note.line.author ? <span className="truncate">{note.line.author}</span> : null}
                  <span>{note.line.date ? noteTime(note.line.date, locale) : relativeTime(summary.updated_at, locale)}</span>
                  {note.line.session ? <span className="truncate">{t('source.threadGone', { label: note.line.session })}</span> : null}
                </InlineMeta>
              ) : (
                <>
                  <h3 className="text-foreground text-xl leading-snug font-medium text-balance [overflow-wrap:anywhere]">{title}</h3>
                  {preview ? null : (
                    <InlineMeta className="flex-nowrap [&>*:nth-child(2)]:shrink-0">
                      {hasMemoryAuthor(summary.updated_by) ? <span className="truncate">{authorName(summary.updated_by)}</span> : null}
                      <span>{relativeTime(summary.updated_at, locale)}</span>
                    </InlineMeta>
                  )}
                </>
              )}
            </div>
            {!page || preview ? null : (
              <div className={cn('flex shrink-0 items-center gap-1', editing && 'invisible')} {...actionsHidden}>
                {page.can_edit ? (
                  <Button ref={editRef} variant="ghost" className="text-muted-foreground" onClick={onEdit}>
                    {t('edit')}
                  </Button>
                ) : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button ref={historyRef} variant="ghost" size="icon" className="text-muted-foreground" aria-label={t('actions')}>
                      <DotsThreeIcon weight="bold" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={onHistory}>
                      <ClockCounterClockwiseIcon />
                      {t('history.title')}
                    </DropdownMenuItem>
                    {(note ? page.can_edit : page.can_delete) ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => (note ? note.onDelete() : setDeleting(true))}>
                          <TrashIcon />
                          {t('delete')}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </header>
        ) : (
          <header className="flex flex-col items-start gap-3 @xl/reader:flex-row @xl/reader:justify-between @xl/reader:gap-6">
            <div className="flex min-w-0 flex-col gap-1.5">
              <h2 className="text-2xl leading-tight font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
                {title}
              </h2>
              <p hidden={!!preview} className="text-muted-foreground text-xs leading-snug">
                {updated}
              </p>
            </div>
            {/* While editing the buttons hide but keep their place, so the body does not move. */}
            {!page || preview ? null : (
              <div
                className={cn('flex shrink-0 flex-wrap items-center gap-1.5 pt-0.5', editing && 'invisible')}
                {...actionsHidden}
              >
                {page.can_edit ? (
                  <Button variant="outline" className={ACTION} onClick={onEdit}>
                    <PencilSimpleIcon aria-hidden />
                    {t('edit')}
                  </Button>
                ) : null}
                <Button ref={historyRef} variant="outline" className={ACTION} onClick={onHistory}>
                  <ClockCounterClockwiseIcon aria-hidden />
                  {t('history.title')}
                </Button>
                {page.can_delete ? (
                  <Button variant="outline" className={ACTION} onClick={() => setDeleting(true)}>
                    <TrashIcon aria-hidden />
                    {t('delete')}
                  </Button>
                ) : null}
              </div>
            )}
          </header>
        )}
        {pageError && !page ? (
          <div className="pt-8">
            <ErrorState
              size="sm"
              title={t('pageLoadError')}
              action={
                <Button variant="outline" onClick={onRetry}>
                  {t('retry')}
                </Button>
              }
            />
          </div>
        ) : page && preview ? (
          <Suspense fallback={<BodySkeleton className={bodyTop} />}>
            <MemoryBody
              key={`preview:${preview.version_id}`}
              projectId={projectId}
              page={{ ...page, body: preview.snapshot.body }}
              pages={pages}
              editing={false}
              onSelectPage={onSelectPage}
              onDone={() => {}}
              onReload={() => {}}
              quiet={quiet}
            />
          </Suspense>
        ) : page ? (
          <>
            <Suspense fallback={<BodySkeleton className={bodyTop} />}>
              <MemoryBody
                key={`${note?.line.raw ?? page.version_no}:${editorRun}`}
                projectId={projectId}
                page={note ? { ...page, body: note.line.text } : page}
                pages={pages}
                editing={editing}
                onSelectPage={onSelectPage}
                onDone={onEditDone}
                onReload={onReload}
                onDraftChange={onDraftChange}
                quiet={quiet}
                onSave={note?.onSave}
              />
            </Suspense>
            {note ? null : <PageFooter projectId={projectId} page={page} onSelectPage={onSelectPage} />}
          </>
        ) : (
          <DelayedBodySkeleton className={bodyTop} />
        )}
      </article>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('deleteTitle', { title: summary.title })}
        description={t('deleteDescription')}
        confirmLabel={t('delete')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={confirmDelete}
      />
    </div>
  );
}

/**
 * Above the title while a version is previewed: when and by whom, then
 * "Restore this version" and "Back to current". Esc outside the History
 * sheet also returns (the sheet handles its own Esc).
 */
function PreviewBar({
  projectId,
  page,
  version,
  focus,
  onEnd,
}: {
  projectId: string;
  page: ProjectMemoryPage;
  version: ProjectMemoryVersion;
  /** Move focus to "Back to current" (the History sheet that held it closed). */
  focus: boolean;
  onEnd?: () => void;
}) {
  const t = useTranslations('spaces.memory');
  const locale = useLocale();
  const authorName = useMemoryAuthorName();
  const { restore, restoring } = useRestoreMemoryVersion(projectId, page, () => onEnd?.());
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) backRef.current?.focus({ preventScroll: true });
  }, [focus, version.version_id]);
  useEffect(() => {
    if (!onEnd) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || hasOpenFloatingLayer()) return;
      event.preventDefault();
      onEnd();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onEnd]);
  // Narrow reader: the actions wrap under the text, to the right.
  return (
    <Alert className="mb-6 flex-wrap">
      <AlertMedia>
        <ClockCounterClockwiseIcon className="text-kortix-blue" aria-hidden />
      </AlertMedia>
      <AlertContent className="basis-40">
        <AlertTitle>{t('history.viewing', { time: relativeTime(version.created_at, locale) })}</AlertTitle>
        {hasMemoryAuthor(version.author) ? (
          <AlertDescription>{t('history.viewingBy', { author: authorName(version.author) })}</AlertDescription>
        ) : null}
      </AlertContent>
      <AlertActions className="ml-auto">
        <Button ref={backRef} variant="ghost" onClick={onEnd}>
          {t('history.backToCurrent')}
        </Button>
        {page.can_edit ? (
          <Button
            variant="outline"
            disabled={restoring}
            aria-busy={restoring || undefined}
            onClick={() => restore(version)}
          >
            {t('history.restore')}
          </Button>
        ) : null}
      </AlertActions>
    </Alert>
  );
}

/** A text line's placeholder inside the line box of `line` (its font size and line height), so the real line lands where it sat. */
export function Line({ line, className }: { line: string; className: string }) {
  return (
    <div className={line}>
      <Skeleton className={cn('inline-block rounded-md py-0 align-middle', className)} />
    </div>
  );
}

/** The body's placeholder: three paragraphs at the body's type, line height and gap. */
function BodySkeleton({ className = 'pt-8' }: { className?: string }) {
  const BODY = 'text-base leading-relaxed';
  return (
    <div aria-busy className={cn('flex flex-col gap-4', className)}>
      <div>
        <Line line={BODY} className="h-3.5 w-full" />
        <Line line={BODY} className="h-3.5 w-1/2" />
      </div>
      <div>
        <Line line={BODY} className="h-3.5 w-full" />
        <Line line={BODY} className="h-3.5 w-2/3" />
      </div>
      <Line line={BODY} className="h-3.5 w-5/6" />
    </div>
  );
}

/** The body's placeholder after 150 ms: a page that loads faster shows none (no flash). */
function DelayedBodySkeleton({ className }: { className?: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return shown ? <BodySkeleton className={className} /> : null;
}

/**
 * The reader before the layer has loaded: the title's and "Updated …"'s line
 * boxes, then the body. No Edit, History or Delete: they come with the page.
 */
export function MemoryReaderSkeleton({ className, quiet = false }: { className?: string; quiet?: boolean }) {
  return (
    <div className={cn('@container/reader min-h-0 flex-1 overflow-hidden', className)}>
      <div className={cn('flex flex-col', quiet ? 'mx-auto w-full max-w-2xl' : 'px-6 py-8 @2xl/reader:px-16 @2xl/reader:py-10')}>
        {/* Where "All pages" sits on a narrow container. */}
        {quiet ? null : <div className="mb-4 h-7 @md/memory:hidden" />}
        <div className="flex flex-col gap-1.5">
          <Line line={quiet ? 'text-xl leading-snug' : 'text-2xl leading-tight'} className="h-5 w-56" />
          <Line line={quiet ? 'text-xs' : 'text-xs leading-snug'} className="h-2.5 w-36" />
        </div>
        <BodySkeleton className={quiet ? 'pt-6' : undefined} />
      </div>
    </div>
  );
}

/** Under the body: the numbered sources and the related pages. */
function PageFooter({
  projectId,
  page,
  onSelectPage,
}: {
  projectId: string;
  page: ProjectMemoryPage;
  onSelectPage: (pageId: string) => void;
}) {
  const t = useTranslations('spaces.memory');
  return (
    <>
      {page.sources.length > 0 ? <SourceList sources={page.sources} projectId={projectId} /> : null}
      {page.related.length > 0 ? (
        <div className="flex flex-col gap-2.5 pt-8">
          <h3 className="text-muted-foreground text-xs leading-snug">{t('relatedPages')}</h3>
          <div className="flex flex-wrap gap-2">
            {page.related.map((related) => (
              <Button
                key={related.page_id}
                variant="outline"
                className="max-w-full px-3.5 text-xs font-normal"
                onClick={() => onSelectPage(related.page_id)}
              >
                <span className="truncate">{related.title}</span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}
