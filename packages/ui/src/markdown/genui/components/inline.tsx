'use client';

import { CheckCircleIcon, InfoIcon, WarningIcon } from '@phosphor-icons/react';
import { createContext, useContext, type ReactNode } from 'react';

import { MarkdownImage, MarkdownLink } from '../../unified-markdown';
import { cn } from '../../../lib/utils';
import { badgeTone, type BadgeTone, genuiBadgeClass } from '../badge-class';

import type { GenuiComponentProps } from '../sdk';
import { GenuiPictures, MissingPicture, PictureButton, useFailedImages } from './image-frame';

export { BADGE_TONE, badgeTone, genuiBadgeClass, type BadgeTone } from '../badge-class';
// Paper Callout 14 (semibold title): the tone is the /15 fill and the solid 16px glyph; title and body stay ink (D5).
const CALLOUT = {
  info: { icon: InfoIcon, well: 'bg-kortix-blue/15', glyph: 'text-kortix-blue' },
  warn: { icon: WarningIcon, well: 'bg-kortix-orange/15', glyph: 'text-kortix-orange' },
  success: { icon: CheckCircleIcon, well: 'bg-kortix-green/15', glyph: 'text-kortix-green' },
} as const;

export function GenuiBadge({ props }: GenuiComponentProps) {
  return (
    // `self-start`: in a column a badge keeps its own width instead of stretching into a bar.
    <span className={cn(genuiBadgeClass(badgeTone(props.tone)), 'self-start')}>
      {props.label}
    </span>
  );
}

export function GenuiCallout({ props }: GenuiComponentProps) {
  const callout = CALLOUT[props.tone as keyof typeof CALLOUT] ?? CALLOUT.info;
  return (
    <div role="note" className={cn('flex gap-2.5 rounded-xl px-3.5 py-2.5', callout.well)}>
      {/* mt-0.5 centers the 16px glyph on the first 20px line, of the title or of the body. */}
      <callout.icon className={cn('mt-0.5 size-4 shrink-0', callout.glyph)} weight="fill" aria-hidden />
      <div className="flex min-w-0 flex-col text-sm">
        {props.title ? <span className="text-foreground font-[550]">{props.title}</span> : null}
        <p className="text-foreground text-pretty">{props.body}</p>
      </div>
    </div>
  );
}

/** Set inside an image gallery (layout.tsx): the tile sizes the image, which covers it. A `tile` shows its caption on hover. */
export const GenuiImageGridContext = createContext<false | 'lead' | 'tile'>(false);

/** One image: it opens in the full-screen viewer. An image that does not load leaves its text, or one quiet row. */
export function GenuiImage({ node, props }: GenuiComponentProps) {
  const inGrid = useContext(GenuiImageGridContext);
  const failed = useFailedImages();
  const src = String(props.src);
  const name = String(props.caption || props.alt);
  const picture = (
    <PictureButton
      id={node.id}
      src={src}
      name={name}
      className={cn(inGrid && 'size-full [&>span]:size-full', !inGrid && props.text && 'w-full')}
    >
      <MarkdownImage src={src} alt={props.alt} flush onError={() => failed.add(src)} />
    </PictureButton>
  );
  // A gallery opens as one set (layout.tsx) and drops an image that fails.
  if (inGrid) return <ImageFigure caption={props.caption} inGrid={inGrid}>{picture}</ImageFigure>;
  if (failed.has(src)) return props.text ? <p className="text-foreground text-sm text-pretty">{props.text}</p> : <MissingPicture name={name} />;
  return (
    <GenuiPictures pictures={[{ key: node.id, src, name }]}>
      {props.text ? (
        // An image with text is a figure: the picture beside the sentences that say what to look for in it.
        <figure className="flex items-start gap-4">
          <span className="bg-muted w-28 shrink-0 overflow-hidden rounded-xl sm:w-40 [&_img]:w-full [&_img]:rounded-none [&_img]:outline-0">{picture}</span>
          <figcaption className="text-foreground min-w-0 text-sm text-pretty">{props.text}</figcaption>
        </figure>
      ) : (
        <ImageFigure caption={props.caption} inGrid={false}>
          {picture}
        </ImageFigure>
      )}
    </GenuiPictures>
  );
}

function ImageFigure({ caption, inGrid, children }: { caption: unknown; inGrid: false | 'lead' | 'tile'; children: ReactNode }) {
  return (
    <figure
      className={cn(
        // A single image sits in the terminal surface in both themes: a photo reads the same on light and
        // dark. A gallery tile takes the muted well, so a transparent product shot is not boxed in black.
        'group/image relative flex items-center justify-center overflow-hidden rounded-xl',
        inGrid ? 'bg-muted' : 'bg-terminal-surface',
        '[&_img]:rounded-none [&_img]:outline-0',
        inGrid ? 'size-full [&_img]:size-full [&_img]:object-cover' : 'max-h-[420px] [&_img]:max-h-[420px] [&_img]:w-auto',
      )}
    >
      {children}
      {caption ? (
        <figcaption
          className={cn(
            // The press goes to the picture under the caption.
            'bg-terminal-surface/80 text-terminal-fg pointer-events-none absolute bottom-2.5 left-2.5 max-w-[calc(100%-1.25rem)] truncate rounded-lg px-2 py-1 text-xs',
            // A gallery tile shows its caption on hover or focus; the lead and a single image always show theirs.
            inGrid === 'tile' && 'opacity-0 transition-opacity group-focus-within/image:opacity-100 group-hover/image:opacity-100',
          )}
        >
          {String(caption)}
        </figcaption>
      ) : null}
    </figure>
  );
}

export function GenuiLink({ props }: GenuiComponentProps) {
  return <MarkdownLink href={props.href}>{props.label}</MarkdownLink>;
}
