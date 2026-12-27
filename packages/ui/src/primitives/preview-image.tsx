'use client';

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import * as React from 'react';

import { Close } from '../icons/close';
import { VisuallyHidden } from '../lib/base-ui-compat';
import { cn } from '../lib/utils';
import { dialogContentZ, dialogOverlayZ, useDialogDepth } from '../lib/z-stack';
import { useUiStrings } from '../providers/ui-provider';
import { Button } from './button';
import { Dialog, DialogClose, DialogPopup, DialogPortal, DialogTrigger, type DialogContentBaseProps } from './dialog';
import Loading from './loading';

/** The image preview root: a dialog on the layer stack, so it opens above the page and any open dialog. */
const PreviewImage = Dialog;

const PreviewImageTrigger = DialogTrigger;

const PreviewImagePortal = DialogPortal;

const PreviewImageClose = DialogClose;

const PreviewImageOverlay = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<'div'>>(
  ({ className, style, ...props }, ref) => {
    const depth = useDialogDepth();
    return (
      <DialogPrimitive.Backdrop
        ref={ref}
        forceRender
        className={cn('fixed inset-0 bg-black/40', className)}
        style={{ zIndex: dialogOverlayZ(depth), ...style }}
        {...props}
      />
    );
  },
);
PreviewImageOverlay.displayName = 'PreviewImageOverlay';

interface PreviewImageContentProps extends DialogContentBaseProps {
  fileContent?: string;
  fileName?: string;
  fullscreen?: boolean;
}

const MIN_ZOOM = 0.7;
const DEFAULT_ZOOM = 1;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.1;
const DEFAULT_ORIGIN = '50% 50%';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The picture, or a line saying why there is none yet. Keyed by source, so a new one starts at loading. */
function PreviewPicture({ src, alt }: { src?: string; alt: string }) {
  const strings = useUiStrings();
  const image = React.useRef<HTMLImageElement>(null);
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'unavailable'>('loading');

  // A picture the browser already holds shows on the first frame, with no loading line.
  React.useLayoutEffect(() => {
    if (image.current?.complete && image.current.naturalWidth > 0) setStatus('ready');
  }, []);

  return (
    <>
      {src ? (
        <img
          ref={image}
          src={src}
          alt={alt}
          width={1920}
          height={1080}
          hidden={status !== 'ready'}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('unavailable')}
          className="pointer-events-auto max-h-[100vh] w-auto object-contain"
        />
      ) : null}
      {status === 'ready' ? null : (
        <p
          role="status"
          className="bg-popover text-foreground flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
        >
          {status === 'loading' ? <Loading /> : null}
          {status === 'loading' ? strings.imageLoading : strings.imageUnavailable}
        </p>
      )}
    </>
  );
}

const PreviewImageContent = React.forwardRef<HTMLDivElement, PreviewImageContentProps>(({ className, style, fileContent, fileName, ...props }, ref) => {
  const depth = useDialogDepth();
  const [zoomLevel, setZoomLevel] = React.useState(DEFAULT_ZOOM);
  const [transformOrigin, setTransformOrigin] = React.useState(DEFAULT_ORIGIN);

  const [zoomedContent, setZoomedContent] = React.useState(fileContent);
  if (fileContent !== zoomedContent) {
    setZoomedContent(fileContent);
    setZoomLevel(DEFAULT_ZOOM);
    setTransformOrigin(DEFAULT_ORIGIN);
  }

  const getTransformOrigin = (
    event: React.MouseEvent<HTMLDivElement> | React.WheelEvent<HTMLDivElement>,
  ) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return DEFAULT_ORIGIN;
    }

    const x = ((event.clientX - rect.left) / rect.width) * 100;
    const y = ((event.clientY - rect.top) / rect.height) * 100;
    const xPercent = clamp(x, 0, 100);
    const yPercent = clamp(y, 0, 100);

    return `${xPercent}% ${yPercent}%`;
  };

  const handleWheelZoom = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    setTransformOrigin(getTransformOrigin(event));
    setZoomLevel((currentZoom) => {
      const nextZoom = event.deltaY < 0 ? currentZoom + ZOOM_STEP : currentZoom - ZOOM_STEP;
      return clamp(Number(nextZoom.toFixed(1)), MIN_ZOOM, MAX_ZOOM);
    });
  };

  const handleImageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    setTransformOrigin(getTransformOrigin(event));
    setZoomLevel((currentZoom) => (currentZoom > DEFAULT_ZOOM ? DEFAULT_ZOOM : MAX_ZOOM));
  };

  return (
    <PreviewImagePortal>
      <PreviewImageOverlay />
      <DialogPopup
        ref={ref}
        // The popup fills the window: presses beside the picture fall through to the backdrop, which closes.
        className={cn(
          'pointer-events-none fixed top-[50%] left-[50%] grid h-full w-full -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-4 shadow-md duration-moderate sm:rounded-xl',
          className,
        )}
        style={{ zIndex: dialogContentZ(depth), ...style }}
        {...props}
      >
        <VisuallyHidden>
          <DialogPrimitive.Title>Image preview</DialogPrimitive.Title>
        </VisuallyHidden>

        <div
          className="pointer-events-auto absolute top-3 right-3 z-[60] flex gap-1"
          onClick={(event) => event.stopPropagation()}
        >
          <PreviewImageClose asChild>
            <Button
              size="icon"
              type="button"
              aria-label="Close image preview"
              className="text-background hover:bg-action"
            >
              <Close className="size-4" />
            </Button>
          </PreviewImageClose>
        </div>

        <div
          className={cn(
            'flex h-full max-h-[100vh] w-[100vw] items-center justify-center overflow-auto',
            // Zoomed in, the picture scrolls: its scrollbars take the pointer.
            zoomLevel > DEFAULT_ZOOM && 'pointer-events-auto',
          )}
          onWheel={handleWheelZoom}
          onClick={handleImageClick}
        >
          <div
            className={cn(zoomLevel > DEFAULT_ZOOM ? 'cursor-zoom-out' : 'cursor-zoom-in')}
            style={{
              transform: `scale(${zoomLevel})`,
              transformOrigin,
              transition: 'transform 200ms',
            }}
          >
            <PreviewPicture key={fileContent} src={fileContent} alt={fileName || 'Image preview'} />
          </div>
        </div>
      </DialogPopup>
    </PreviewImagePortal>
  );
});
PreviewImageContent.displayName = 'PreviewImageContent';

export {
  PreviewImage,
  PreviewImageClose,
  PreviewImageContent,
  PreviewImageOverlay,
  PreviewImagePortal,
  PreviewImageTrigger,
};
