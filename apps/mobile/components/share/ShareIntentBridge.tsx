/**
 * Share into Kortix from another app (`expo-share-intent`): the shared text,
 * link and files land in a project home's composer. No screen of its own.
 *
 * The project is the one on screen, else the one this user had open last
 * (`useLastProjectStore`). It opens like a tapped push for a project without
 * a session (`requestOpen(projectId, null)`): `PushNotificationsBridge` moves
 * to it and ProjectScreen goes back to project home, where `ProjectHome`
 * takes the draft (`useSharedDraftStore`). Signed out, the draft waits for the
 * sign-in; the start screen then opens a project and its home takes it.
 *
 * A binary without the native module (an OTA update on an older build) never
 * receives a share: the hook is disabled there.
 */
import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { useGlobalSearchParams, useSegments } from 'expo-router';
import { ShareIntentModule, useShareIntent } from 'expo-share-intent';

import { useAuthContext } from '@/contexts';
import { log } from '@/lib/logger';
import { sharedDraftFromIntent } from '@/lib/share-intent';
import { useLastProjectStore } from '@/stores/last-project-store';
import { usePushStore } from '@/stores/push-store';
import { useSharedDraftStore } from '@/stores/shared-draft-store';

// iOS takes shares through a share extension, which ships once its signing
// (provisioning profile and App Group) is set up; until then only Android
// receives shares (`disableIOS` in app.json).
const SHARE_INTENT_OPTIONS = { disabled: !ShareIntentModule || Platform.OS === 'ios' };

export function ShareIntentBridge() {
  const { hasShareIntent, shareIntent, resetShareIntent, error } = useShareIntent(SHARE_INTENT_OPTIONS);
  const { isAuthenticated, isLoading, mfaRequired, user } = useAuthContext();
  const signedIn = isAuthenticated && !mfaRequired;
  const userId = user?.id ?? null;
  const segments = useSegments() as string[];
  const { id: routeProjectId } = useGlobalSearchParams<{ id?: string }>();
  const currentProjectId =
    segments[0] === 'projects' && segments[1] === '[id]' && typeof routeProjectId === 'string' ? routeProjectId : null;
  const pending = useSharedDraftStore((s) => s.pending);
  const [lastProjectHydrated, setLastProjectHydrated] = useState(() =>
    useLastProjectStore.persist.hasHydrated()
  );

  useEffect(() => {
    if (useLastProjectStore.persist.hasHydrated()) {
      setLastProjectHydrated(true);
      return;
    }
    return useLastProjectStore.persist.onFinishHydration(() => {
      setLastProjectHydrated(true);
    });
  }, []);

  // A new share: keep it as a draft and clear the native copy, so a resume
  // does not deliver it again.
  const resetRef = useRef(resetShareIntent);
  resetRef.current = resetShareIntent;
  useEffect(() => {
    if (!hasShareIntent) return;
    const draft = sharedDraftFromIntent(shareIntent);
    resetRef.current();
    if (draft) useSharedDraftStore.getState().hold(draft);
  }, [hasShareIntent, shareIntent]);

  useEffect(() => {
    if (error) log.warn('[SHARE] Share intent not read:', error);
  }, [error]);

  // Signed in: open the project whose home takes the draft. On cold start,
  // wait for `useLastProjectStore` AsyncStorage hydration before falling back.
  useEffect(() => {
    if (!pending || pending.projectId || !signedIn || !userId) return;
    if (!currentProjectId && !lastProjectHydrated) return;
    const projectId = currentProjectId ?? useLastProjectStore.getState().byUser[userId] ?? null;
    if (!projectId) return;
    useSharedDraftStore.getState().target(projectId);
    usePushStore.getState().requestOpen(projectId, null);
  }, [pending, signedIn, userId, currentProjectId, lastProjectHydrated]);

  // A sign-out drops a draft the signed-in user did not send.
  const wasSignedIn = useRef(signedIn);
  useEffect(() => {
    if (wasSignedIn.current && !signedIn && !isLoading) useSharedDraftStore.getState().clear();
    wasSignedIn.current = signedIn;
  }, [signedIn, isLoading]);

  return null;
}
