/**
 * Over-the-air update handling. Renders nothing.
 *
 * - Launch: the native module checks on load (`checkAutomatically: "ON_LOAD"`,
 *   launch wait 0 ms), so launch never waits on the network. A found update
 *   downloads in the background.
 * - Foreground: checks again at most once every 6 hours, 800 ms after the
 *   return, and downloads silently.
 * - A downloaded update applies on the next cold start. The running app is
 *   never reloaded: a reload mid-session reads to the user as a crash. The one
 *   exception is an update found while the splash is still up:
 *   `LaunchUpdateScreen` installs it before the first screen.
 *
 * `Updates.useUpdates()` re-renders on every native state change, so it lives
 * in this leaf instead of the root layout.
 */

import { useEffect, useRef } from 'react';
import * as Updates from 'expo-updates';
import { addResumeListener } from '@/lib/utils/app-resume';
import { log } from '@/lib/logger';

const FOREGROUND_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Minimum wait before retrying a failed download of the same update. */
const FETCH_RETRY_BACKOFF_MS = 15 * 60 * 1000;
/** Last of the deferred resume work: nothing on screen waits for it. */
const OTA_RESUME_DELAY_MS = 800;

export function OtaUpdateManager() {
  const { isUpdateAvailable, isUpdatePending, isDownloading, availableUpdate } = Updates.useUpdates();
  const isChecking = useRef(false);
  const isFetching = useRef(false);
  const lastFetchAttempt = useRef<{ key: string; at: number } | null>(null);
  // The native launch check counts as the first check.
  const lastCheckAt = useRef<number | null>(null);

  // The launch check found an update the native module has not fetched yet.
  // Guard with `lastFetchAttempt` + backoff so a download failure never re-triggers
  // an infinite fetch loop when `isDownloading` flips back to `false`.
  useEffect(() => {
    if (__DEV__ || !Updates.isEnabled) return;
    if (!isUpdateAvailable || isDownloading || isUpdatePending) return;
    if (isChecking.current || isFetching.current) return;

    const updateKey = availableUpdate?.updateId ?? availableUpdate?.type ?? 'unknown';
    const previous = lastFetchAttempt.current;
    if (previous && previous.key === updateKey && Date.now() - previous.at < FETCH_RETRY_BACKOFF_MS) {
      return;
    }

    isFetching.current = true;
    lastFetchAttempt.current = { key: updateKey, at: Date.now() };
    Updates.fetchUpdateAsync()
      .catch((error) => {
        log.error('❌ OTA: Failed to fetch update:', error);
      })
      .finally(() => {
        isFetching.current = false;
      });
  }, [isUpdateAvailable, isDownloading, isUpdatePending, availableUpdate]);

  useEffect(() => {
    if (lastCheckAt.current === null) lastCheckAt.current = Date.now();
    if (__DEV__ || !Updates.isEnabled) return;

    const checkInBackground = async () => {
      if (isChecking.current || isFetching.current) return;
      if (Date.now() - (lastCheckAt.current ?? 0) < FOREGROUND_CHECK_INTERVAL_MS) return;
      isChecking.current = true;
      try {
        const update = await Updates.checkForUpdateAsync();
        if (update.isAvailable) {
          isFetching.current = true;
          try {
            await Updates.fetchUpdateAsync();
            log.log('✅ OTA: Update downloaded; applies on next launch');
          } finally {
            isFetching.current = false;
          }
        }
        // Only record the check timestamp once the check (and any download) succeeds,
        // so an offline check never locks out OTA updates for 6 hours.
        lastCheckAt.current = Date.now();
      } catch (error) {
        log.error('❌ OTA: Foreground check failed:', error);
      } finally {
        isChecking.current = false;
      }
    };

    return addResumeListener(() => void checkInBackground(), OTA_RESUME_DELAY_MS);
  }, []);

  return null;
}
