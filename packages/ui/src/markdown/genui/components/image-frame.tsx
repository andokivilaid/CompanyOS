'use client';

import { ImageBrokenIcon } from '@phosphor-icons/react';
import { createContext, lazy, Suspense, useContext, useState, type ReactNode } from 'react';

import { useMarkdownImage } from '../../unified-markdown';
import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import type { MediaViewerItem } from '../../../session/media/media-viewer';

// The viewer loads with the first picture someone opens, not with every reply.
const MediaViewer = lazy(() => import('../../../session/media/media-viewer').then((module) => ({ default: module.MediaViewer })));

/** The URLs that failed to load. Keyed by URL, not by node: a node whose URL changes gets a fresh try. */
export function useFailedImages() {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  return {
    has: (src: unknown) => failed.has(String(src)),
    add: (src: unknown) => setFailed((known) => (known.has(String(src)) ? known : new Set(known).add(String(src)))),
  };
}

export type GenuiPicture = { key: string; src: string; name: string };

const OpenPicture = createContext<((key: string) => void) | null>(null);

/** Opens its pictures in the app's full-screen viewer, one set for one block: arrows, a counter, zoom. */
export function GenuiPictures({ pictures, children }: { pictures: GenuiPicture[]; children: ReactNode }) {
  const image = useMarkdownImage();
  const [openKey, setOpenKey] = useState<string | null>(null);
  // Mounted from the first opening on, so the closing fade still plays.
  const [used, setUsed] = useState(false);
  const items = pictures.flatMap(({ key, src, name }): MediaViewerItem[] => {
    const resolved = image(src);
    return resolved.src && !resolved.blocked ? [{ key, name, kind: 'image', source: { src: resolved.src } }] : [];
  });
  const open = (key: string) => {
    setUsed(true);
    setOpenKey(key);
  };
  return (
    <OpenPicture.Provider value={open}>
      {children}
      {used ? (
        <Suspense fallback={null}>
          <MediaViewer items={items} openKey={openKey} onOpenKeyChange={setOpenKey} />
        </Suspense>
      ) : null}
    </OpenPicture.Provider>
  );
}

/** The press target around a picture. A remote image that waits for its own "load" button stays plain: buttons never nest. */
export function PictureButton({ id, src, name, className, children }: { id: string; src: string; name: string; className?: string; children: ReactNode }) {
  const t = useTranslations('genui');
  const image = useMarkdownImage();
  const open = useContext(OpenPicture);
  if (!open || image(src).blocked) return <span className={cn('block', className)}>{children}</span>;
  return (
    <button
      type="button"
      onClick={() => open(id)}
      aria-label={`${t('openImage')}: ${name}`}
      className={cn('focus-visible:ring-ring block cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-inset', className)}
    >
      {children}
    </button>
  );
}

/** A picture that did not load says what it was, in one quiet row, never a broken-image frame. */
export function MissingPicture({ name }: { name: string }) {
  return (
    <div className="bg-muted text-muted-foreground flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm">
      <ImageBrokenIcon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 text-pretty">{name}</span>
    </div>
  );
}
