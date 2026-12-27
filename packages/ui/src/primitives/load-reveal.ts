import { useEffect, useState } from 'react';

/** The 200ms of `.kx-fade` (`styles/components.css`), and a margin so the class never leaves mid-fade. */
const REVEAL_MS = 250;

/**
 * `kx-fade` for the content that replaces the skeleton of a section's first
 * load, and nothing in every other case: content that was ready at mount, a
 * refetch, a save, or a filter change that draws the skeleton again. The
 * class leaves once the fade ends, so a later remount (a tab switch) does not
 * replay it.
 */
export function useLoadReveal(loading: boolean): string | undefined {
  const [phase, setPhase] = useState<'ready' | 'loading' | 'revealed' | 'done'>(loading ? 'loading' : 'ready');
  if (loading && (phase === 'ready' || phase === 'revealed')) setPhase('done');
  if (!loading && phase === 'loading') setPhase('revealed');
  useEffect(() => {
    if (phase !== 'revealed') return;
    const timer = setTimeout(() => setPhase('done'), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  return phase === 'revealed' && !loading ? 'kx-fade' : undefined;
}
