'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Reveal once, cycle only while on screen.
 *
 * `drawn` LATCHES so the panel builds itself a single time. `visible` does not,
 * because the cycle is an interval, and an interval still firing for a panel
 * nobody is looking at is a timer leak with a repaint attached to it.
 */
export function usePanelActivity() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        // One report can hold a leave and a return: the last entry is the current state.
        const onScreen = entries.at(-1)?.isIntersecting ?? false;
        setVisible(onScreen);
        if (onScreen) setDrawn(true);
      },
      { threshold: 0.3 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return { ref, visible, drawn };
}
