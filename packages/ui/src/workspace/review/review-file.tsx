'use client';

import type { ApiReviewFile, ArtifactKind } from '@kortix/sdk';

import { FileTypeIcon, fileTypeKind } from '../../icons/file-type-icon';
import { cn } from '../../lib/utils';
import { KIND_GLYPH } from '../../primitives/kind-glyphs';
import { reviewFileLabel } from './review-file-label';
import type { ReviewItem } from './types';

type OutputFile = Pick<ApiReviewFile, 'path' | 'title' | 'kind'>;

const KIND_OF_TYPE: Partial<Record<ReturnType<typeof fileTypeKind>, ArtifactKind>> = {
  doc: 'doc', sheet: 'sheet', slides: 'slides', pdf: 'pdf', web: 'page',
};

/** What an output is: the artifact's own kind, else what its name says. Null: an image, code or a video, which are no library kind. */
export function reviewFileKind(file: Pick<OutputFile, 'path' | 'kind'>): ArtifactKind | null {
  if (file.kind && file.kind in KIND_GLYPH) return file.kind;
  if (/\.(md|mdx|markdown|txt)$/i.test(file.path)) return 'doc';
  return KIND_OF_TYPE[fileTypeKind(file.path)] ?? null;
}

/** The files a review shows, the main one first. */
export function reviewFilesOf(item: ReviewItem | undefined): OutputFile[] {
  return item?.kind === 'output' ? (item.detail.work?.files ?? []) : [];
}

/** The output's own icon, the one Files shows: a doc, slides, a sheet, a PDF, a page, a canvas. */
export function ReviewFileGlyph({ file, className }: { file: Pick<OutputFile, 'path' | 'kind'>; className?: string }) {
  const kind = reviewFileKind(file);
  const Glyph = kind && KIND_GLYPH[kind];
  return Glyph ? <Glyph className={cn('size-4 shrink-0', className)} /> : <FileTypeIcon name={file.path} className={cn('size-4', className)} />;
}

/** An output: its icon and what it is called. */
export function ReviewFile({ file }: { file: OutputFile }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={file.path}>
      <ReviewFileGlyph file={file} />
      <span className="truncate">{reviewFileLabel(file)}</span>
    </span>
  );
}
