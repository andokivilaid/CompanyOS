import { useState } from 'react';

/**
 * A lazily loaded dialog mounts on its first open and stays mounted, so it keeps
 * its close animation. Before the first open nothing loads and nothing renders.
 */
export function useMountAfterOpen(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}

/**
 * The last non-null value: a dialog keyed by a target (`sessionToRename`) keeps
 * drawing it while it animates closed after the target is cleared.
 */
export function useLastTarget<T>(target: T | null | undefined): T | null {
  const [last, setLast] = useState<T | null>(target ?? null);
  if (target != null && target !== last) setLast(target);
  return target ?? last;
}
