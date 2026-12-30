'use client';

/** The slide frame that both present views draw with: the audience view and the presenter window. */

import { cn } from '@kortix/ui';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useDeck, useDeckStore } from './deck-context';
import { PresentMedia } from './deck-present-media';
import {
  PRESENT_FADE_MS,
  quietMedia,
  showPresentSlide,
  stageSrcdoc,
  syncStage,
} from './deck-stage-sync';
import { DeckBaseContext } from './deck-thumb';
import { SLIDE_H, SLIDE_W } from './deck-view';

const prefersReducedMotion = (win: Window) =>
  win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/**
 * One slide of the deck, letterboxed at 16:9 in its parent (which must be positioned). The deck
 * runs in a sandboxed frame without scripts, written once and patched in place like the stage.
 */
export function PresentFrame({
  slideId,
  fade,
  title,
  slideClassName,
  mute = false,
  media = false,
}: {
  slideId: string | null;
  fade: boolean;
  title: string;
  /** Mute every media element (the presenter window: sound plays in the audience view only). */
  mute?: boolean;
  /** Classes of the letterboxed slide box (a border, rounded corners). */
  slideClassName?: string;
  /** Videos play over the slide (the audience view; the presenter shows posters). */
  media?: boolean;
}) {
  const store = useDeckStore();
  const base = useContext(DeckBaseContext);
  const deck = useDeck((s) => s.deck);
  const slideHtml = useDeck((s) => s.slideHtml);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [loaded, setLoaded] = useState(false);
  const [srcdoc] = useState(() => stageSrcdoc(store.getState().deck, base, null));
  const shown = useRef<string | null>(null);

  // The parent may live in the presenter window: observe with that window's ResizeObserver.
  useLayoutEffect(() => {
    const el = box.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new win.ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    syncStage(doc, deck, slideHtml, base);
    quietMedia(doc, shown.current, mute);
  }, [loaded, deck, slideHtml, base, mute]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    const win = box.current?.ownerDocument.defaultView;
    if (!loaded || !doc || !win) return;
    const animate = fade && shown.current !== null && !prefersReducedMotion(win);
    showPresentSlide(doc, slideId, shown.current, animate);
    quietMedia(doc, slideId, mute);
    shown.current = slideId;
    if (!animate) return;
    // Once the fade is over, the slide it left stops showing under the new one.
    const done = win.setTimeout(
      () => showPresentSlide(doc, slideId, null, true),
      PRESENT_FADE_MS + 20,
    );
    return () => win.clearTimeout(done);
  }, [loaded, slideId, fade, mute]);

  const scale = size.w && size.h ? Math.min(size.w / SLIDE_W, size.h / SLIDE_H) : 0;
  return (
    <div ref={box} className="absolute inset-0 overflow-hidden">
      <div
        className={cn('absolute overflow-hidden', slideClassName)}
        style={{
          width: SLIDE_W * scale,
          height: SLIDE_H * scale,
          left: (size.w - SLIDE_W * scale) / 2,
          top: (size.h - SLIDE_H * scale) / 2,
          visibility: loaded && scale ? 'visible' : 'hidden',
        }}
      >
        <iframe
          ref={frame}
          title={title}
          sandbox="allow-same-origin"
          srcDoc={srcdoc}
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
          className="pointer-events-none absolute top-0 left-0 origin-top-left border-0"
          style={{ width: SLIDE_W, height: SLIDE_H, transform: `scale(${scale})` }}
        />
        {media ? <PresentMedia frame={frame} loaded={loaded} slideId={slideId} scale={scale} /> : null}
      </div>
    </div>
  );
}
