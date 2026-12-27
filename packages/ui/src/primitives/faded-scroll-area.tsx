'use client';

import { cn } from '../lib/utils';
import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

/** A mask that hides the content toward each edge that has more to scroll. */
function fadeMask(horizontal: boolean, start: boolean, end: boolean): string | undefined {
  if (!start && !end) return undefined;
  const dir = horizontal ? 'to right' : 'to bottom';
  const head = start ? 'transparent 0, black var(--fade-size)' : 'black 0';
  const tail = end ? 'black calc(100% - var(--fade-size)), transparent 100%' : 'black 100%';
  return `linear-gradient(${dir}, ${head}, ${tail})`;
}

export const FadedScrollArea = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<'div'> & {
    fadeColor?: string;
    orientation?: 'vertical' | 'horizontal';
    rootClassName?: string;
    /** Tailwind spacing unit (`10` → `h-10`) or a CSS length (`1.5rem`). */
    fadeSize?: string;
    /**
     * `overlay` paints a `fadeColor` gradient over the content. It only
     * matches an opaque surface. `mask` fades the content itself with
     * `mask-image`, so the edge matches any surface behind it, including a
     * translucent or blurred one. `fadeColor` is ignored in `mask` mode.
     */
    fadeMode?: 'overlay' | 'mask';
  }
>(function FadedScrollArea(
  {
    children,
    className,
    fadeColor = 'from-sidebar',
    orientation = 'vertical',
    rootClassName,
    fadeSize = '10',
    fadeMode = 'overlay',
    style,
    ...props
  },
  ref,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showStartFade, setShowStartFade] = useState(false);
  const [showEndFade, setShowEndFade] = useState(false);
  const isHorizontal = orientation === 'horizontal';
  const fadeSizeValue = /^\d+(\.\d+)?$/.test(fadeSize.trim())
    ? `calc(var(--spacing) * ${fadeSize.trim()})`
    : fadeSize.trim();

  const setScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  const updateScrollFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    if (isHorizontal) {
      const { scrollLeft, scrollWidth, clientWidth } = el;
      const maxScroll = scrollWidth - clientWidth;
      const canScroll = maxScroll > 1;
      if (!canScroll) {
        setShowStartFade(false);
        setShowEndFade(false);
        return;
      }
      setShowStartFade(scrollLeft > 1);
      setShowEndFade(scrollLeft < maxScroll - 1);
      return;
    }

    const { scrollTop, scrollHeight, clientHeight } = el;
    const maxScroll = scrollHeight - clientHeight;
    const canScroll = maxScroll > 1;
    if (!canScroll) {
      setShowStartFade(false);
      setShowEndFade(false);
      return;
    }
    setShowStartFade(scrollTop > 1);
    setShowEndFade(scrollTop < maxScroll - 1);
  }, [isHorizontal]);

  const rafIdRef = useRef<number | null>(null);

  const scheduleUpdateScrollFades = useCallback(() => {
    if (rafIdRef.current !== null) return;
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      updateScrollFades();
      return;
    }
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      updateScrollFades();
    });
  }, [updateScrollFades]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    scheduleUpdateScrollFades();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleUpdateScrollFades) : null;
    if (ro) {
      ro.observe(el);
      // Rows that load after mount grow the content, not the box: watch both.
      // Assumes stable direct children (one list element, as the callers use).
      for (const child of el.children) ro.observe(child);
    }
    el.addEventListener('scroll', scheduleUpdateScrollFades, { passive: true });
    window.addEventListener('resize', scheduleUpdateScrollFades, { passive: true });
    return () => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      ro?.disconnect();
      el.removeEventListener('scroll', scheduleUpdateScrollFades);
      window.removeEventListener('resize', scheduleUpdateScrollFades);
    };
  }, [scheduleUpdateScrollFades]);

  return (
    <div
      className={cn(
        'relative flex min-h-0 min-w-0',
        isHorizontal ? 'w-full min-w-0 flex-1 self-center' : 'h-full flex-col',
        rootClassName,
      )}
      style={{ '--fade-size': fadeSizeValue, ...style } as React.CSSProperties}
    >
      {fadeMode === 'overlay' ? (
        <>
          <div
            className={cn(
              'pointer-events-none absolute z-10 transition-opacity',
              fadeColor,
              isHorizontal
                ? 'inset-y-0 left-0 w-(--fade-size) bg-gradient-to-r to-transparent'
                : 'inset-x-0 top-0 h-(--fade-size) bg-gradient-to-b to-transparent',
              showStartFade ? 'opacity-100' : 'opacity-0',
            )}
            aria-hidden
          />
          <div
            className={cn(
              'pointer-events-none absolute z-10 transition-opacity',
              fadeColor,
              isHorizontal
                ? 'inset-y-0 right-0 w-(--fade-size) bg-gradient-to-l to-transparent'
                : 'inset-x-0 bottom-0 h-(--fade-size) bg-gradient-to-t to-transparent',
              showEndFade ? 'opacity-100' : 'opacity-0',
            )}
            aria-hidden
          />
        </>
      ) : null}
      <div
        ref={setScrollRef}
        className={cn(
          'scrollbar-hide min-h-0 min-w-0 flex-1 overscroll-contain pb-0',
          isHorizontal ? 'touch-pan-x overflow-x-auto overflow-y-hidden' : 'overflow-y-auto',
          className,
        )}
        style={
          fadeMode === 'mask'
            ? { maskImage: fadeMask(isHorizontal, showStartFade, showEndFade) }
            : undefined
        }
        {...props}
      >
        {children}
      </div>
    </div>
  );
});

FadedScrollArea.displayName = 'FadedScrollArea';
