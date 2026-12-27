'use client';

import { useTranslations } from '../../../i18n';
/**
 * The "Changes" section of a change's review page: every file the branch
 * touched, each with its live diff open underneath. Reuses the project-files
 * diff stack (DiffRenderer + useChangeRequestDiff) so the review shows the REAL
 * branch state and updates as the agent revises. Connected mode only (needs a
 * cr id + ProjectFilesProvider, which the connected inbox provides).
 */

import { Button } from '../../../primitives/button';
import { Skeleton } from '../../../primitives/skeleton';
import { DiffStat } from '../../../primitives/status';
import { splitPath, splitUnifiedPatch } from '../../../changes';
import { DiffRenderer } from './diff-renderer';
import { useChangeRequestDiff } from '../hooks/use-change-requests';
import { cn } from '../../../internal/lib/utils';
import { useEffect, useMemo, useRef, useState } from 'react';

/** A file the pane asked to show: `seq` changes on every ask, so asking twice scrolls twice. */
export interface ChangeFileFocus {
  path: string;
  seq: number;
}

export function ChangeFiles({
  crId,
  headRef,
  focus,
  onPreviewFile,
  include,
}: {
  crId: string;
  /** The change's `head_ref` when the caller knows it (`useChangeRequestDiff`). */
  headRef?: string;
  focus?: ChangeFileFocus | null;
  /** Open a file full screen as it is on the change's head. Absent: names do not open. */
  onPreviewFile?: (path: string) => void;
  /** Which files the list shows. Absent: every file the change touched. */
  include?: (file: { path: string; status: string }) => boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const { data, isLoading, isError } = useChangeRequestDiff(crId, headRef);
  // Every file starts open — the diff is what a reviewer came for. Collapsing
  // is per file and remembered until the page is left.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const patchByPath = useMemo(() => splitUnifiedPatch(data?.patch ?? ''), [data?.patch]);

  const files = (data?.files ?? []).filter((f) => !include || include(f));
  const listRef = useRef<HTMLDivElement>(null);
  // A file row in "What changed" asks for its diff: open it (adjusted during
  // render, once per ask) and bring it into view once the list is drawn.
  const [askedSeq, setAskedSeq] = useState<number | null>(null);
  if (focus && focus.seq !== askedSeq) {
    setAskedSeq(focus.seq);
    if (closed.has(focus.path)) {
      const next = new Set(closed);
      next.delete(focus.path);
      setClosed(next);
    }
  }
  useEffect(() => {
    if (!focus || !data) return;
    const el = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-change-file]') ?? [])].find(
      (node) => node.dataset.changeFile === focus.path,
    );
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el?.scrollIntoView?.({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  }, [focus, data]);
  const allClosed = files.length > 0 && closed.size === files.length;
  // The server could not produce patch text at all (a diff whose output
  // outgrows the API's exec buffer, or a git timeout) — the file list still
  // stands, but every body has to say so instead of staying blank.
  const patchTruncated = data?.patch_truncated === true;

  let body: React.ReactNode;
  if (isLoading) {
    body = (
      <>
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-24 rounded-lg" />
      </>
    );
  } else if (isError || files.length === 0) {
    body = (
      <div className="text-muted-foreground py-6 text-center text-sm">
        {tI18nComplete.raw('text9de1afb68dd7')}
      </div>
    );
  } else {
    body = files.map((f) => {
      const { name, dir } = splitPath(f.path);
      const patch = patchByPath.get(f.path);
      const open = !closed.has(f.path);
      const toggle = () =>
        setClosed((prev) => {
          const next = new Set(prev);
          if (next.has(f.path)) next.delete(f.path);
          else next.add(f.path);
          return next;
        });
      // A deleted file has nothing at the head to open.
      const previewable = !!onPreviewFile && f.status !== 'deleted';
      return (
        <section key={f.path} data-change-file={f.path} className="scroll-mt-16">
          {/* The whole row folds the diff; the name, when it can, opens the file. */}
          <div
            role="button"
            tabIndex={0}
            aria-expanded={open}
            aria-label={f.path}
            onClick={toggle}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggle();
              }
            }}
            className="hover:bg-hover duration-fast focus-visible:ring-ring flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          >
            <span className="min-w-0 flex-1 truncate text-sm">
              {previewable ? (
                <button
                  type="button"
                  data-change-file-preview={f.path}
                  aria-label={tOutcome('previewFile', { name })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPreviewFile(f.path);
                  }}
                  className="text-foreground focus-visible:ring-ring max-w-full truncate rounded-sm text-left font-medium underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:outline-none"
                >
                  {name}
                </button>
              ) : (
                <span className="text-foreground font-medium">{name}</span>
              )}
              {dir && <span className="text-muted-foreground ml-1.5">{dir}</span>}
            </span>
            <DiffStat additions={f.additions} deletions={f.deletions} className="shrink-0 text-xs" />
          </div>
          {open ? (
            patch ? (
              <div className="border-border border-t">
                <DiffRenderer patch={patch} />
              </div>
            ) : (
              <div className="border-border text-muted-foreground border-t px-3 py-3 text-xs">
                {tI18nComplete.raw(patchTruncated ? 'texte3d92a0125e7' : 'text903237107ab6')}
              </div>
            )
          ) : null}
        </section>
      );
    });
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-foreground text-sm font-medium">
          {tI18nComplete.raw('textbbd4b6a86bc6')}
        </h2>
        {files.length > 1 && (
          <Button
            variant="ghost"
            onClick={() => setClosed(allClosed ? new Set() : new Set(files.map((f) => f.path)))}
          >
            {allClosed
              ? tI18nComplete.raw('texta3e586be3eff')
              : tI18nComplete.raw('text25f7b3721119')}
          </Button>
        )}
      </div>
      <div
        ref={listRef}
        className={cn(
          files.length > 0 && !isLoading && !isError && 'divide-border divide-y overflow-hidden rounded-lg border',
        )}
      >
        {body}
      </div>
    </section>
  );
}
