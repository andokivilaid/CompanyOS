'use client';

/**
 * The presenter for /talk. Not the /presentations engine: a canvas
 * 1600 wide whose height follows the window, from 900 (16:9, a projector) to
 * 1000 (16:10, a MacBook), scaled to fill it, so neither screen shows bars.
 * Slides lay out in flex, so the extra height goes to their content. No slide
 * ever scrolls.
 *
 * Keys: → Space PageDown next · ← PageUp back · Home End · F fullscreen · N notes.
 * Mouse: wheel down next, wheel up back (one notch, one slide).
 * The slide number lives in the URL hash (#12), so a reload stays on the slide.
 */

import { cn } from '@kortix/ui';
import { CornersOutIcon, NotepadIcon, XIcon } from '@phosphor-icons/react';
import { AnimatePresence, m } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';

import { CANVAS, SLIDES } from './talk-slides';

const W = CANVAS.w;
/** Wheel delta (px) that makes one step, and how long a step locks the wheel. */
const WHEEL_STEP = 40;
const WHEEL_LOCK_MS = 350;

function slideFromHash(): number {
  if (typeof window === 'undefined') return 0;
  const n = Number.parseInt(window.location.hash.slice(1), 10);
  return Number.isFinite(n) ? Math.min(Math.max(n - 1, 0), SLIDES.length - 1) : 0;
}

export function TalkDeck() {
  const [index, setIndex] = useState(0);
  const [scale, setScale] = useState(0);
  const [H, setH] = useState<number>(CANVAS.minH);
  const [notes, setNotes] = useState(false);
  // Wheel state lives outside React: it changes on every wheel event and never renders.
  const [wheel] = useState(() => ({ sum: 0, lockedUntil: 0 }));
  // Slides carry live homepage parts (random logo draws, animation clocks); render them in the browser only.
  const [mounted, setMounted] = useState(false);

  const go = useCallback((next: number) => {
    const i = Math.min(Math.max(next, 0), SLIDES.length - 1);
    setIndex(i);
    window.history.replaceState(null, '', `#${i + 1}`);
  }, []);

  useLayoutEffect(() => {
    setIndex(slideFromHash());
    setMounted(true);
    const fit = () => {
      const h = Math.min(Math.max((W * window.innerHeight) / window.innerWidth, CANVAS.minH), CANVAS.maxH);
      setH(h);
      setScale(Math.min(window.innerWidth / W, window.innerHeight / h));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key;
      if (k === 'ArrowRight' || k === ' ' || k === 'PageDown') go(index + 1);
      else if (k === 'ArrowLeft' || k === 'PageUp') go(index - 1);
      else if (k === 'Home') go(0);
      else if (k === 'End') go(SLIDES.length - 1);
      else if (k === 'f' || k === 'F') {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen().catch(() => undefined);
      } else if (k === 'n' || k === 'N') setNotes((v) => !v);
      else return;
      e.preventDefault();
    };
    const onHash = () => setIndex(slideFromHash());
    // Mouse wheel: one notch is one slide. A trackpad sends a stream of small
    // deltas with inertia, so deltas add up to a threshold and a step locks
    // further steps for WHEEL_LOCK_MS. The notes drawer keeps its own scroll.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || (e.target instanceof Element && e.target.closest('aside'))) return;
      const now = performance.now();
      if (now < wheel.lockedUntil) return;
      const dy = e.deltaMode === 0 ? e.deltaY : e.deltaY * 40;
      wheel.sum = Math.sign(dy) === Math.sign(wheel.sum) ? wheel.sum + dy : dy;
      if (Math.abs(wheel.sum) < WHEEL_STEP) return;
      go(index + (wheel.sum > 0 ? 1 : -1));
      wheel.sum = 0;
      wheel.lockedUntil = now + WHEEL_LOCK_MS;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', onHash);
    window.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('wheel', onWheel);
    };
  }, [go, index, wheel]);

  const slide = SLIDES[index]!;

  return (
    <div className="bg-background text-foreground fixed inset-0 z-50 overflow-hidden select-none">
      {/* Progress: one hairline across the top. */}
      <div className="bg-border absolute inset-x-0 top-0 h-px">
        <div
          className="bg-foreground duration-slow h-full w-full origin-left transition-transform"
          style={{ transform: `scaleX(${(index + 1) / SLIDES.length})` }}
        />
      </div>

      {/* The canvas. A click in the left third goes back, anywhere else forward. */}
      <div
        className="absolute top-1/2 left-1/2 origin-center"
        style={{ width: W, height: H, transform: `translate(-50%, -50%) scale(${scale})`, opacity: scale ? 1 : 0 }}
        onClick={(e) => {
          // The live homepage demo has its own tabs and pause control: those clicks stay there.
          if ((e.target as HTMLElement).closest('button, a, [role="tab"], input')) return;
          const r = e.currentTarget.getBoundingClientRect();
          go(e.clientX - r.left < r.width / 3 ? index - 1 : index + 1);
        }}
      >
        <AnimatePresence mode="wait" initial={false}>
          <m.div
            key={slide.id}
            className="absolute inset-0"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
          >
            {mounted ? slide.node : null}
          </m.div>
        </AnimatePresence>
      </div>

      {/* Presenter controls, out of the way. */}
      <div className="text-muted-foreground absolute right-4 bottom-4 flex items-center gap-1 font-mono text-xs">
        <span className="px-2 tabular-nums">
          {String(index + 1).padStart(2, '0')} / {SLIDES.length}
        </span>
        <button type="button" aria-label="Speaker notes (N)" onClick={() => setNotes((v) => !v)} className="hover:text-foreground rounded-md p-1.5">
          <NotepadIcon className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Fullscreen (F)"
          onClick={() => void document.documentElement.requestFullscreen().catch(() => undefined)}
          className="hover:text-foreground rounded-md p-1.5"
        >
          <CornersOutIcon className="size-4" />
        </button>
      </div>

      {/* Speaker notes: never on the canvas. */}
      {notes ? (
        <aside className="bg-popover border-border absolute inset-x-0 bottom-0 max-h-[40vh] overflow-y-auto border-t px-8 py-6">
          <div className="mx-auto flex max-w-4xl items-start gap-6">
            <p className="text-muted-foreground w-24 shrink-0 pt-1 text-xs">Notes · {index + 1}</p>
            <p className={cn('text-foreground flex-1 text-base leading-relaxed')}>{slide.notes}</p>
            <button type="button" aria-label="Close notes" onClick={() => setNotes(false)} className="text-muted-foreground hover:text-foreground p-1">
              <XIcon className="size-4" />
            </button>
          </div>
        </aside>
      ) : null}
    </div>
  );
}
