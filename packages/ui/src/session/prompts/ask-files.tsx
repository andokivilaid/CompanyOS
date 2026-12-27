'use client';

import type { ApiReviewFile, RuntimeQuestionFile } from '@kortix/sdk';
import { lazy, Suspense, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Skeleton } from '../../primitives/skeleton';

const WorkPreview = lazy(async () => ({
  default: (await import('../../workspace/review/work-preview')).WorkPreview,
}));
const WorkPreviewFullScreen = lazy(async () => ({
  default: (await import('../../workspace/review/work-preview')).WorkPreviewFullScreen,
}));
const WorkThumb = lazy(async () => ({
  default: (await import('../../workspace/review/work-thumb')).WorkThumb,
}));

/** What a question is about, above its answers: one file in place, several as pictures that open. */
export function AskFiles({ projectId, files }: { projectId: string | null | undefined; files: readonly RuntimeQuestionFile[] }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const [open, setOpen] = useState<ApiReviewFile | null>(null);
  if (!projectId || files.length === 0) return null;
  // An artifact shows the version it has now: the agent names it by id alone.
  const shown = files.map(
    (file, index): ApiReviewFile =>
      'artifact_id' in file
        ? { path: '', ref: '', artifact_id: file.artifact_id, title: t('questionFile', { current: index + 1 }) }
        : file,
  );
  const loading = <Skeleton className="aspect-video w-full rounded-lg" />;
  if (shown.length === 1) {
    return (
      <Suspense fallback={loading}>
        <WorkPreview projectId={projectId} file={shown[0]!} />
      </Suspense>
    );
  }
  return (
    <>
      <div className="grid grid-cols-2 gap-2 @lg/question:grid-cols-3">
        {shown.map((file, index) => (
          <div
            key={file.artifact_id ?? `${file.path}@${file.ref}`}
            className="hover:border-foreground/20 duration-fast relative aspect-video overflow-hidden rounded-lg border transition-colors"
          >
            <Suspense fallback={loading}>
              <WorkThumb projectId={projectId} file={file} />
            </Suspense>
            {/* Over the picture, not around it: a document's picture holds buttons of its own. */}
            <button
              type="button"
              aria-label={t('openQuestionFile', { current: index + 1, total: shown.length })}
              onClick={() => setOpen(file)}
              className="focus-visible:ring-ring absolute inset-0 cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset"
            />
          </div>
        ))}
      </div>
      {open ? (
        <Suspense fallback={null}>
          <WorkPreviewFullScreen projectId={projectId} file={open} onClose={() => setOpen(null)} />
        </Suspense>
      ) : null}
    </>
  );
}
