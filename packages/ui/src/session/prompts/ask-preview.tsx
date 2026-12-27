'use client';

import type { ApiReviewFile } from '@kortix/sdk';
import { lazy, Suspense, type ReactNode } from 'react';

import { getFileCategory } from '../../files/viewer/preview-policy';
import { Skeleton } from '../../primitives/skeleton';

const WorkPreview = lazy(async () => ({
  default: (await import('../../workspace/review/work-preview')).WorkPreview,
}));

/** The picture or video of one choice of a question (`QuestionPrompt` `renderPreview`), wherever the question is asked. */
export function askPreview(projectId: string | null | undefined, file: ApiReviewFile): ReactNode {
  const kind = getFileCategory(file.path);
  if (!projectId || (kind !== 'image' && kind !== 'video')) return null;
  return (
    <Suspense fallback={<Skeleton className="aspect-video w-full rounded-lg" />}>
      <WorkPreview projectId={projectId} file={file} />
    </Suspense>
  );
}
