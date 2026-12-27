'use client';

/**
 * The full-screen viewer for the pictures and videos of one message: the
 * composer's tiles and the sent message's tiles open the same one.
 *
 * The open item stands in the centre and its neighbours show at the edges.
 * The arrow keys, the arrows under it, a swipe or a press on a neighbour move
 * between them. A press on the open picture zooms it; a press beside it closes.
 */

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { Close } from '../../icons/close';
import { useTranslations } from '../../i18n';
import { VisuallyHidden } from '../../lib/base-ui-compat';
import { cn } from '../../lib/utils';
import { dialogContentZ, dialogOverlayZ, useDialogDepth } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { Dialog, DialogClose, DialogPopup, DialogPortal } from '../../primitives/dialog';
import Loading from '../../primitives/loading';

/** What an item shows: its address, `null` while its bytes load, or that they never came. */
export type MediaSource = { src: string | null; failed?: boolean };

export interface MediaViewerItem {
  key: string;
  name: string;
  kind: 'image' | 'video';
  /** Draws the item once its address is known. It mounts only near the open item, so far ones load nothing. */
  source: MediaSource | ((draw: (source: MediaSource) => ReactNode) => ReactNode);
  /** Offered when the browser cannot show the item. */
  onDownload?: () => void;
}

const ZOOM = 2;
const SWIPE_PX = 50;
const EASE = 'ease-[cubic-bezier(0.23,1,0.32,1)]';
// The hover fill is solid: a fading one reads as a disabled button on black.
const CONTROL = 'text-foreground hover:bg-secondary dark:hover:bg-secondary pointer-events-auto rounded-full';
const AT_END =
  'text-muted-foreground/50 hover:text-muted-foreground/50 cursor-default hover:bg-transparent dark:hover:bg-transparent';

export function MediaViewer({
  items,
  openKey,
  onOpenKeyChange,
  resumed = false,
}: {
  items: readonly MediaViewerItem[];
  /** The item on screen. `null` closes the viewer. */
  openKey: string | null;
  onOpenKeyChange: (key: string | null) => void;
  /** Continues a viewer that was open a frame ago: it shows at once, with no fade in. */
  resumed?: boolean;
}) {
  const open = openKey !== null && items.some((item) => item.key === openKey);
  return (
    // Portal events bubble through React parents: the composer card and the
    // message row must not take a press or a key meant for the viewer.
    <div className="contents" onClick={stop} onMouseDown={stop} onPointerDown={stop}>
      <Dialog open={open} onOpenChange={(next) => !next && onOpenKeyChange(null)}>
        <MediaViewerPopup items={items} openKey={openKey} resumed={resumed} onMove={onOpenKeyChange} />
      </Dialog>
    </div>
  );
}

const NONE: ReadonlySet<string> = new Set();

const stop = (event: { stopPropagation(): void }) => event.stopPropagation();

function MediaViewerPopup({
  items,
  openKey,
  resumed,
  onMove,
}: {
  items: readonly MediaViewerItem[];
  openKey: string | null;
  resumed: boolean;
  onMove: (key: string) => void;
}) {
  const t = useTranslations('mediaViewer');
  const depth = useDialogDepth();
  // The closing fade still draws the last item.
  const [shownKey, setShownKey] = useState(openKey);
  if (openKey !== null && openKey !== shownKey) setShownKey(openKey);
  const index = Math.max(0, items.findIndex((item) => item.key === shownKey));
  // An item stays mounted until the viewer closes, so going back never loads it again.
  const [seen, setSeen] = useState<ReadonlySet<string>>(NONE);
  const near = items.filter((_, at) => Math.abs(at - index) <= 1);
  if (openKey === null) {
    if (seen.size > 0) setSeen(NONE);
  } else if (near.some((item) => !seen.has(item.key))) {
    setSeen(new Set([...seen, ...near.map((item) => item.key)]));
  }
  const popup = useRef<HTMLDivElement>(null);
  const swipeFrom = useRef<number | null>(null);

  const move = (step: -1 | 1) => {
    const next = items[index + step];
    if (next) onMove(next.key);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.stopPropagation();
    // A focused video seeks with its own arrow keys.
    if (event.target instanceof HTMLVideoElement) return;
    event.preventDefault();
    move(event.key === 'ArrowLeft' ? -1 : 1);
  };
  const onPointerDown = (event: PointerEvent) => {
    swipeFrom.current = event.pointerType === 'touch' && event.isPrimary ? event.clientX : null;
  };
  const onPointerUp = (event: PointerEvent) => {
    const from = swipeFrom.current;
    swipeFrom.current = null;
    if (from === null || !event.isPrimary) return;
    const distance = event.clientX - from;
    if (Math.abs(distance) >= SWIPE_PX) move(distance > 0 ? -1 : 1);
  };

  return (
    <DialogPortal>
      <DialogPrimitive.Backdrop
        forceRender
        className={cn(
          'duration-moderate fixed inset-0 bg-black/90 transition-opacity data-[ending-style]:opacity-0',
          !resumed && 'data-[starting-style]:opacity-0',
          EASE,
        )}
        style={{ zIndex: dialogOverlayZ(depth) }}
      />
      <DialogPopup
        ref={popup}
        // The arrow keys work at once: focus starts on the viewer, not on a control.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          popup.current?.focus();
        }}
        onKeyDown={onKeyDown}
        // `dark`: the backdrop is black in both themes. The popup fills the window, so a press
        // beside the picture falls through to the backdrop, which closes. `clip`, not `hidden`: focus must
        // not scroll the side items into view and shift the whole viewer.
        className={cn(
          'dark text-foreground pointer-events-none fixed inset-0 overflow-clip outline-none',
          'duration-moderate transition-opacity data-[ending-style]:opacity-0',
          !resumed && 'data-[starting-style]:opacity-0',
          EASE,
        )}
        style={{ zIndex: dialogContentZ(depth) }}
      >
        <VisuallyHidden>
          <DialogPrimitive.Title>{items[index]?.name ?? t('title')}</DialogPrimitive.Title>
        </VisuallyHidden>

        <div
          className="absolute inset-x-4 top-14 bottom-16 touch-pinch-zoom sm:inset-x-[12.5%]"
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerCancel={() => (swipeFrom.current = null)}
        >
          {items.map((item, at) =>
            seen.has(item.key) || Math.abs(at - index) <= 1 ? (
              <Slide key={item.key} item={item} distance={at - index} onSelect={() => onMove(item.key)} />
            ) : null,
          )}
        </div>

        <DialogClose asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('close')}
            className={cn(CONTROL, 'absolute top-3 right-3')}
          >
            <Close className="size-4" />
          </Button>
        </DialogClose>

        {items.length > 1 && (
          <div className="absolute inset-x-0 bottom-4 flex items-center justify-center gap-2">
            {/* `aria-disabled`, never `disabled`: a disabled button drops the focus, and the arrow keys with it. */}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('previous')}
              aria-disabled={index === 0}
              onClick={() => move(-1)}
              className={cn(CONTROL, index === 0 && AT_END)}
            >
              <CaretLeftIcon />
            </Button>
            <span aria-live="polite" className="pointer-events-auto min-w-14 text-center text-sm tabular-nums select-none">
              {t('position', { index: index + 1, total: items.length })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('next')}
              aria-disabled={index === items.length - 1}
              onClick={() => move(1)}
              className={cn(CONTROL, index === items.length - 1 && AT_END)}
            >
              <CaretRightIcon />
            </Button>
          </div>
        )}
      </DialogPopup>
    </DialogPortal>
  );
}

/** How far each side stands from the centre. The second half pulls a narrow item in, so its edge always shows. */
const SLIDE = {
  [-1]: '-translate-x-[calc(100%+0.5rem)] sm:-translate-x-[calc(100%+4vw)]',
  0: 'translate-x-0',
  1: 'translate-x-[calc(100%+0.5rem)] sm:translate-x-[calc(100%+4vw)]',
};
/** The slide's `duration-300`, and a frame. */
const SLIDE_MS = 320;
const PULL = { [-1]: 'translate-x-[calc(50cqw-50%)]', 0: 'translate-x-0', 1: 'translate-x-[calc(50%-50cqw)]' };
const GLIDE = cn('transition-[translate,opacity] duration-300 motion-reduce:transition-opacity', EASE);

function Slide({ item, distance, onSelect }: { item: MediaViewerItem; distance: number; onSelect: () => void }) {
  const offset = Math.sign(distance) as -1 | 0 | 1;
  const active = offset === 0;
  const neighbour = Math.abs(distance) === 1;
  const draw = (source: MediaSource) => <Media item={item} source={source} active={active} />;
  return (
    <div
      aria-hidden={!active}
      className={cn(
        '[container-type:size] absolute inset-0 flex items-center justify-center',
        GLIDE,
        SLIDE[offset],
        neighbour && 'opacity-40',
        !active && !neighbour && 'opacity-0',
      )}
    >
      <div className={cn('relative flex', GLIDE, PULL[offset])}>
        <div inert={!active} className="flex">
          {typeof item.source === 'function' ? item.source(draw) : draw(item.source)}
        </div>
        {neighbour && (
          <button
            type="button"
            tabIndex={-1}
            onClick={onSelect}
            className="pointer-events-auto absolute inset-0 cursor-pointer"
          />
        )}
      </div>
    </div>
  );
}

const MEDIA = 'max-h-[100cqh] max-w-[100cqw] rounded-lg object-contain select-none';

function Media({ item, source, active }: { item: MediaViewerItem; source: MediaSource; active: boolean }) {
  const t = useTranslations('mediaViewer');
  // Which address failed or loaded, so a new address starts over.
  const [settled, setSettled] = useState<{ src: string; ok: boolean } | null>(null);
  const { src } = source;
  const outcome = settled && settled.src === src ? settled.ok : null;
  const failed = source.failed || outcome === false;
  const settle = (ok: boolean) => src && setSettled({ src, ok });

  if (failed)
    return (
      <div className="pointer-events-auto flex flex-col items-center gap-3 text-sm">
        <p role="status">{t(item.kind === 'video' ? 'videoUnavailable' : 'imageUnavailable')}</p>
        {item.onDownload && (
          <Button type="button" variant="secondary" onClick={item.onDownload}>
            {t('download')}
          </Button>
        )}
      </div>
    );
  return (
    <>
      {src &&
        (item.kind === 'video' ? (
          <Video src={src} name={item.name} active={active} hidden={outcome === null} onSettled={settle} />
        ) : (
          <Picture src={src} name={item.name} active={active} hidden={outcome === null} onSettled={settle} />
        ))}
      {outcome === null && (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Loading />
          {t('loading')}
        </p>
      )}
    </>
  );
}

interface MediaProps {
  src: string;
  name: string;
  active: boolean;
  hidden: boolean;
  onSettled: (ok: boolean) => void;
}

/** Pressed, the picture zooms to the pointer; the pointer then moves across it. */
function Picture({ src, name, active, hidden, onSettled }: MediaProps) {
  const image = useRef<HTMLImageElement>(null);
  const [zoomed, setZoomed] = useState(false);
  if (zoomed && !active) setZoomed(false);

  // A picture the browser already holds shows on the first frame, with no loading line.
  useLayoutEffect(() => {
    if (image.current?.complete && image.current.naturalWidth > 0) onSettled(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  // Written to the element, not to state: it follows every pointer move.
  const aim = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!image.current || !box.width || !box.height) return;
    const part = (at: number, size: number) => Math.min(100, Math.max(0, (at / size) * 100));
    image.current.style.transformOrigin = `${part(event.clientX - box.left, box.width)}% ${part(event.clientY - box.top, box.height)}%`;
  };

  return (
    <button
      type="button"
      hidden={hidden}
      aria-label={name}
      aria-pressed={zoomed}
      className={cn('pointer-events-auto rounded-lg outline-none', zoomed ? 'touch-none cursor-zoom-out' : 'cursor-zoom-in')}
      onClick={(event) => {
        // A key press has no pointer to aim at.
        if (event.detail > 0) aim(event);
        else if (image.current) image.current.style.transformOrigin = '50% 50%';
        setZoomed((now) => !now);
      }}
      onPointerDown={(event) => zoomed && event.stopPropagation()}
      onPointerMove={(event) => zoomed && aim(event)}
    >
      <img
        ref={image}
        src={src}
        alt={name}
        draggable={false}
        onLoad={() => onSettled(true)}
        onError={() => onSettled(false)}
        className={cn(MEDIA, 'duration-moderate transition-[scale] motion-reduce:transition-none', EASE)}
        style={{ scale: zoomed ? ZOOM : 1 }}
      />
    </button>
  );
}

function Video({ src, name, active, hidden, onSettled }: MediaProps) {
  const video = useRef<HTMLVideoElement>(null);
  // The browser fits its control bar to the part of the video on screen when the bar
  // appears, so it appears once the slide is over.
  const [controls, setControls] = useState(false);
  if (controls && !active) setControls(false);
  useEffect(() => {
    if (!active) {
      video.current?.pause();
      return;
    }
    const timer = setTimeout(() => setControls(true), SLIDE_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return (
    <video
      ref={video}
      src={src}
      aria-label={name}
      controls={controls}
      playsInline
      preload="metadata"
      hidden={hidden}
      onLoadedMetadata={(event) => onSettled(event.currentTarget.videoWidth > 0)}
      onError={() => onSettled(false)}
      className={cn(MEDIA, 'pointer-events-auto bg-black')}
    />
  );
}
