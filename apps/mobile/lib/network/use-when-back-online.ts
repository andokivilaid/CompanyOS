import { useEffect, useRef } from 'react';

import { probe } from './use-online-status';

/** The first check comes soon, later ones at most this far apart. */
const FIRST_CHECK_MS = 3_000;
const SLOWEST_CHECK_MS = 30_000;

/**
 * Runs `retry` once the backend answers, while `waiting`: a page that failed
 * offline opens by itself. It asks on its own and does not wait for the shared
 * status to flip: a short drop fails the page and is over before that status
 * says "offline". A retry that fails again doubles the wait.
 */
export function useWhenBackOnline(waiting: boolean, retry: () => void): void {
  const latest = useRef(retry);
  latest.current = retry;
  const retries = useRef(0);
  useEffect(() => {
    if (!waiting) return;
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const check = async () => {
      const reached = await probe();
      if (!active) return;
      if (!reached) {
        schedule(FIRST_CHECK_MS);
        return;
      }
      retries.current += 1;
      latest.current();
    };
    const schedule = (ms: number) => {
      timer = setTimeout(check, ms);
    };
    schedule(Math.min(FIRST_CHECK_MS * 2 ** retries.current, SLOWEST_CHECK_MS));
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [waiting]);
}
