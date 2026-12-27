'use client';

import { Badge } from '../../../primitives/badge';
import Loading from '../../../primitives/loading';
import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { chalkColors } from '@kortix/shared';
import { FileContentRenderer, getFileCategory } from './file-content-renderer';
import { FileAnnotationsProvider } from '../../viewer/file-annotations';

const noAnnotations = () => [];

interface FileThumbnailProps {
  filePath: string;
  fileName: string;
  className?: string;
  onOpen?: () => void;
  /**
   * Render a lightweight placeholder instead of the live preview. Without it,
   * the card shows the placeholder until it comes near the viewport.
   */
  deferPreview?: boolean;
  /** The file is at "Can list" (AD82): no preview, and no spinner, since none will come. */
  listed?: boolean;
}

export { THUMBNAIL_NEAR_MARGIN, useNearViewport } from '../../../hooks/use-near-viewport';
import { useNearViewport } from '../../../hooks/use-near-viewport';

const THUMB_SCALE = 0.28;
const VIRTUAL_PCT = `${100 / THUMB_SCALE}%`;

/**
 * File preview thumbnail. Uses the SAME FileContentRenderer as the full file
 * viewer — so the preview and the opened file are rendered by identical
 * components end-to-end. A uniform CSS scale shrinks the viewport so the
 * rendered output reads as a zoomed-out thumbnail.
 */
export function FileThumbnail({
  filePath,
  fileName,
  className,
  deferPreview,
  listed,
  onOpen,
}: FileThumbnailProps) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const extLower = fileName.split('.').pop()?.toLowerCase() || '';
  // An SVG is an `image` by extension but arrives as TEXT, so
  // `FileContentRenderer` draws its SOURCE — `imageDataUrl` only forms for
  // base64 bytes with an `image/*` mime (file-content-renderer.tsx:545). The
  // image branch below deliberately skips the scale, because a picture fills
  // its box on its own; source does not. An SVG therefore took the picture
  // sizing and rendered `<svg xmlns="…" width="1600"` at full size inside a
  // 120px card. It is a code preview, so it is scaled like one.
  const rendersAsPicture = getFileCategory(fileName) === 'image' && extLower !== 'svg';
  const ext = fileName.includes('.') ? extLower.toUpperCase() : '';
  const extChalk = ext ? chalkColors(ext) : null;

  const extBadge =
    ext && !rendersAsPicture && extChalk ? (
      <Badge
        variant="transparent"
        size="xs"
        className="absolute right-2 bottom-2 z-10 font-semibold tracking-wider uppercase"
        style={{
          backgroundColor: extChalk.background,
          color: extChalk.foreground,
        }}
      >
        {ext}
      </Badge>
    ) : null;

  const [nearRef, near] = useNearViewport<HTMLDivElement>();

  if (listed || deferPreview || !near) {
    return (
      <div
        ref={listed || deferPreview ? undefined : nearRef}
        data-thumbnail-deferred
        className={cn('bg-popover relative overflow-hidden rounded-lg', className)}
      >
        <div className="flex h-full w-full items-center justify-center">
          {listed ? null : <Loading className="text-muted-foreground size-4" />}
        </div>
        {extBadge}
      </div>
    );
  }

  return (
    <div className={cn('bg-popover relative overflow-hidden rounded-lg', className)}>
      {/* A miniature document is decoration; its controls belong outside the scale. */}
      <div
        className="pointer-events-none absolute top-0 left-0 origin-top-left select-none [&_*]:!cursor-default [&_button]:hidden"
        style={
          rendersAsPicture
            ? { width: '100%', height: '100%' }
            : {
                transform: `scale(${THUMB_SCALE})`,
                width: VIRTUAL_PCT,
                height: VIRTUAL_PCT,
              }
        }
        aria-hidden
      >
        {/* No file annotations in a thumbnail: a lint gutter would shift the
            scaled preview. The card's name carries the issue mark instead. */}
        <FileAnnotationsProvider diagnosticsFor={noAnnotations}>
          <FileContentRenderer filePath={filePath} readOnly showHeader={false} imageControls="none" />
        </FileAnnotationsProvider>
      </div>
      {extBadge}
      {onOpen && (extLower === 'md' || extLower === 'mdx') && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          className="bg-popover text-muted-foreground hover:text-foreground absolute bottom-2 left-2 rounded-md px-2 py-1 text-xs font-medium focus-visible:ring-2 focus-visible:outline-none"
        >
          {t.raw('textf5c9bd131486')}
        </button>
      )}
    </div>
  );
}
