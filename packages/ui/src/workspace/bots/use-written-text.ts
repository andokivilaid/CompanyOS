import { useEffect, useRef, useState } from 'react';

/** Text is written out at least this fast (characters a second): faster than a model writes, so it never falls behind one. */
const WRITE_CPS = 450;
/** A long text goes faster: what is left shrinks by about two thirds in this time. */
const WRITE_CATCH_UP_MS = 800;
/** How often the text grows: `useStreamingCadence` smooths the steps between. */
export const WRITE_STEP_MS = 50;

/** How much of a text of `total` characters stands `elapsed` ms after `shown` of them did. Pure. */
export function writtenLength(shown: number, total: number, elapsed: number): number {
  const speed = Math.max(WRITE_CPS / 1000, (total - shown) / WRITE_CATCH_UP_MS);
  return Math.min(total, shown + Math.max(1, Math.ceil(speed * elapsed)));
}

/** The posts already written out: a row that mounts again shows its text at once. */
const seen = new Set<string>();

const skips = () => typeof document === 'undefined' || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The text of a post as the reader sees it written, or null once all of it
 * stands and nothing more comes.
 *
 * The model's words do not arrive evenly: a provider holds the first seconds
 * of a reply back and sends them at once, sometimes the whole reply, and a
 * computer that sends no draft (`useBotChatDrafts`) gives only the finished
 * post. So what arrives is written out at a steady pace, and never dropped in
 * as one block. `live`: the model still writes it. `fresh`: the row came while
 * the reader watched, so it starts empty; every other row shows what it has.
 * All at once in a hidden tab, and with reduced motion.
 */
export function useWrittenText(key: string, text: string, { live, fresh }: { live: boolean; fresh: boolean }): string | null {
  const total = text.length;
  const [length, setLength] = useState(() => (fresh && !seen.has(key) && !skips() ? writtenLength(0, total, WRITE_STEP_MS) : total));
  const received = useRef(total);
  useEffect(() => {
    received.current = total;
  }, [total]);
  useEffect(() => {
    if (fresh) seen.add(key);
  }, [fresh, key]);
  const behind = length < total;
  useEffect(() => {
    if (!behind) return;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const elapsed = now - last;
      last = now;
      const target = received.current;
      setLength((shown) => (skips() ? target : writtenLength(shown, target, elapsed)));
    }, WRITE_STEP_MS);
    return () => clearInterval(timer);
  }, [behind]);
  return live || behind ? text.slice(0, length) : null;
}
