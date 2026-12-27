'use client';

import type { ProjectMemoryPage, ProjectMemoryPageSummary } from '@kortix/sdk';
import { useProjectMemoryPage } from '@kortix/sdk/react';
import { type ComponentProps, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';

import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { SplitSheet, SplitSheetMain } from '../../primitives/split-sheet';
import { MemoryReader } from './memory-reader';
import type { MemoryNote } from './note-lines';

const MemoryHistory = lazy(() =>
  import('./memory-history').then((m) => ({ default: m.MemoryHistory })),
);

type HistoryState = { versionId: string | null; mode: 'sheet' | 'preview' | 'closed' };

/**
 * The open page with its History in a sheet beside it. It owns the edit and
 * the History of one page: the host keys it by the page, so another page
 * starts clean.
 */
export function MemoryPane({
  projectId,
  summary,
  pages,
  historyOpen = false,
  quiet,
  note,
  onSelectPage,
  onBack,
  onDraftChange,
  onRemoved,
  className,
}: {
  projectId: string;
  summary: ProjectMemoryPageSummary;
  /** Opens with its History (`?history=1`). */
  historyOpen?: boolean;
  className?: string;
} & Pick<
  ComponentProps<typeof MemoryReader>,
  'pages' | 'quiet' | 'note' | 'onSelectPage' | 'onBack' | 'onDraftChange' | 'onRemoved'
>) {
  const page = useProjectMemoryPage(projectId, summary.page_id);
  // What the edit started from: a change that arrives meanwhile must not take the words being typed.
  const [editing, setEditing] = useState<{ page: ProjectMemoryPage; line?: MemoryNote } | null>(null);
  const historyRef = useRef<HTMLButtonElement>(null);
  // Bumped by the editor's Reload: a fresh form on the newest version. Not the
  // version itself: a save bumps it too, and a remount would drop the save's
  // own onSuccess (TanStack skips call-time callbacks of an unmounted caller).
  const [editorRun, setEditorRun] = useState(0);
  // `versionId` is the version picked in History (null: the current page).
  // `sheet`: the sheet is open and the reader previews `versionId`.
  // `preview`: the sheet covered the reader (a narrow container), so Preview
  //   closed it; the reader shows `versionId` under its preview bar.
  // `closed`: back to the current page from `preview`; History reopens on `versionId`.
  const [history, setHistory] = useState<HistoryState | null>(historyOpen ? { versionId: null, mode: 'sheet' } : null);
  const previewId = history && history.mode !== 'closed' ? history.versionId : null;
  const handlePreviewEnd = useCallback(
    () =>
      setHistory((open) =>
        open?.mode === 'preview' ? { ...open, mode: 'closed' } : open && { versionId: null, mode: 'sheet' },
      ),
    [],
  );

  const closeHistory = useCallback(() => setHistory(null), []);
  // Closed: focus returns to what opened it, once the page under it shows again.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !history) historyRef.current?.focus({ preventScroll: true });
    wasOpen.current = history !== null;
  }, [history]);

  // In a settings dialog Escape also closes the dialog, and the dialog hears it
  // first. While History or an old version shows, Escape steps back out of that.
  const escape = !quiet || !history || history.mode === 'closed' ? null : previewId ? 'preview' : 'history';
  useEffect(() => {
    if (!escape) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || hasOpenFloatingLayer()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (escape === 'preview') handlePreviewEnd();
      else closeHistory();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [escape, handlePreviewEnd, closeHistory]);

  return (
    <SplitSheet
      size="lg"
      open={history?.mode === 'sheet' && !!page.data}
      onOpenChange={(open) => (open ? undefined : closeHistory())}
      className={className}
    >
      <SplitSheetMain className="flex flex-col">
        <MemoryReader
          projectId={projectId}
          summary={summary}
          page={editing?.page ?? page.data}
          pageError={page.isError}
          pages={pages}
          editing={!!editing}
          editorRun={editorRun}
          onRetry={() => void page.refetch()}
          onSelectPage={onSelectPage}
          onBack={onBack}
          onEdit={() => page.data && setEditing({ page: page.data, line: note?.line })}
          onHistory={() => setHistory((open) => ({ versionId: open?.versionId ?? null, mode: 'sheet' }))}
          onEditDone={() => setEditing(null)}
          onDraftChange={onDraftChange}
          onReload={() =>
            void page.refetch().then(({ data }) => {
              setEditing(data && !note ? { page: data } : null);
              setEditorRun((run) => run + 1);
            })
          }
          onRemoved={onRemoved}
          previewId={previewId}
          previewFocus={history?.mode === 'preview'}
          onPreviewEnd={handlePreviewEnd}
          quiet={quiet}
          // History is the whole page's: a version of it shows as the page.
          note={previewId || !note ? undefined : { ...note, line: editing?.line ?? note.line }}
          historyRef={historyRef}
        />
      </SplitSheetMain>
      {history?.mode === 'sheet' && page.data ? (
        <Suspense fallback={null}>
          <MemoryHistory
            projectId={projectId}
            page={page.data}
            previewId={history.versionId}
            onPreview={(versionId, covered) => setHistory({ versionId, mode: covered && versionId ? 'preview' : 'sheet' })}
            onRestored={() => setHistory({ versionId: null, mode: 'sheet' })}
            quiet={quiet}
          />
        </Suspense>
      ) : null}
    </SplitSheet>
  );
}
