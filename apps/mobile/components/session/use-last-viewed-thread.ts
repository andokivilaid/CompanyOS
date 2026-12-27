import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { threadToRestore } from '@/lib/session/last-viewed-thread';
import { usePushStore } from '@/stores/push-store';
import { useTabStore } from '@/stores/tab-store';

/** True until the first project of this app launch has decided its restore. */
let coldStart = true;

/**
 * Reopens the thread a project showed when iOS ended the app, and records
 * what the project shows for the next launch.
 *
 * Restore: once per app launch, in the first project that opens, after the
 * tab store has loaded from storage. It opens the session the project last
 * showed when that was within 30 minutes (`threadToRestore`), through the
 * same `openSessionById` a tapped notification uses. A pending notification
 * or link open wins: no restore then. So does anything already on screen
 * (`isHome` false, or a covering route such as Files).
 *
 * Record: the project session on screen, or null for home or a page, on every
 * change and when the app goes to the background (so the 30 minutes count
 * from when the user left, not from when the thread opened). Recording starts
 * after the restore decided, so the first render's project home does not
 * replace the record the restore reads.
 */
export function useLastViewedThread({
  projectId,
  ready,
  isHome,
  shownSessionId,
  openSessionById,
  openPending,
}: {
  projectId: string | undefined;
  /** The tab scope is on this project and the screen is focused. */
  ready: boolean;
  /** Project home is on screen: no page, thread, connecting session or covering route. */
  isHome: () => boolean;
  /** The project session on screen (a thread or a connecting session), else null. */
  shownSessionId: string | null;
  openSessionById: (sessionId: string) => void;
  /**
   * A notification or link open was pending in this render. The open effect
   * before this one takes it from the store in the same commit, so the store
   * alone would no longer show it.
   */
  openPending: boolean;
}) {
  const [decided, setDecided] = useState(false);
  const latest = useRef({ isHome, openSessionById, openPending });
  latest.current = { isHome, openSessionById, openPending };

  useEffect(() => {
    if (decided || !projectId || !ready) return;
    let done = false;
    const decide = () => {
      if (done) return;
      done = true;
      setDecided(true);
      if (!coldStart) return;
      coldStart = false;
      if (latest.current.openPending || usePushStore.getState().pendingOpen) return;
      if (!latest.current.isHome()) return;
      const sessionId = threadToRestore(useTabStore.getState().lastViewed[projectId], Date.now());
      if (sessionId) latest.current.openSessionById(sessionId);
    };
    if (useTabStore.persist.hasHydrated()) {
      decide();
      return;
    }
    const unsubscribe = useTabStore.persist.onFinishHydration(decide);
    return () => {
      done = true;
      unsubscribe();
    };
  }, [decided, projectId, ready]);

  const shownRef = useRef(shownSessionId);
  shownRef.current = shownSessionId;
  useEffect(() => {
    if (!decided || !projectId) return;
    useTabStore.getState().rememberViewed(projectId, shownSessionId, Date.now());
  }, [decided, projectId, shownSessionId]);
  useEffect(() => {
    if (!decided || !projectId) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') useTabStore.getState().rememberViewed(projectId, shownRef.current, Date.now());
    });
    return () => subscription.remove();
  }, [decided, projectId]);
}
