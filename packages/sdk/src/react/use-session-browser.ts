'use client';

/**
 * Session browser hooks (core/rest/projects-client/session-browser.ts):
 *   - useSessionBrowser(projectId, sessionId)        — what the session's cloud browser is now (polls)
 *   - useSessionBrowserLiveLink(projectId, sessionId) — mint a live link for this viewer
 *   - useTakeOverSessionBrowser / useReleaseSessionBrowser — take control, give it back
 *   - useBrowserDefaults / useUpdateBrowserDefaults  — the workspace's defaults
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getBrowserDefaults,
  getSessionBrowser,
  releaseSessionBrowser,
  sessionBrowserLiveLink,
  takeOverSessionBrowser,
  updateBrowserDefaults,
  type BrowserSettingsInput,
  type SessionBrowserLiveMode,
  type SessionBrowserStatus,
} from '../core/rest/projects-client';

export const sessionBrowserKeys = {
  all: ['session-browser'] as const,
  session: (projectId: string, sessionId: string) => [...sessionBrowserKeys.all, projectId, sessionId] as const,
  defaults: (projectId: string) => [...sessionBrowserKeys.all, 'defaults', projectId] as const,
};

/**
 * The session's cloud browser. Polls every 5 s while the panel shows it, so a browser that starts, stops or changes hands
 * shows at once; every second while it starts, so its countdown ends when the browser runs.
 */
export function useSessionBrowser(projectId: string | null | undefined, sessionId: string | null | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: sessionBrowserKeys.session(projectId ?? '', sessionId ?? ''),
    queryFn: () => getSessionBrowser(projectId!, sessionId!),
    enabled: Boolean(projectId && sessionId) && options.enabled !== false,
    staleTime: 1_000,
    refetchInterval: (query: { state: { data?: SessionBrowserStatus } }) => (query.state.data?.browser?.state === 'starting' ? 1_000 : 5_000),
    refetchIntervalInBackground: false,
  });
}

/** Mint a live link. Never cached: each one is for this viewer, now. */
export function useSessionBrowserLiveLink(projectId: string, sessionId: string) {
  return useMutation({ mutationFn: (mode: SessionBrowserLiveMode) => sessionBrowserLiveLink(projectId, sessionId, mode) });
}

export function useTakeOverSessionBrowser(projectId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (handoffId?: string | null) => takeOverSessionBrowser(projectId, sessionId, handoffId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: sessionBrowserKeys.session(projectId, sessionId) }),
  });
}

export function useReleaseSessionBrowser(projectId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (handoffId?: string | null) => releaseSessionBrowser(projectId, sessionId, handoffId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: sessionBrowserKeys.session(projectId, sessionId) }),
  });
}

export function useBrowserDefaults(projectId: string | null | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: sessionBrowserKeys.defaults(projectId ?? ''),
    queryFn: () => getBrowserDefaults(projectId!),
    enabled: Boolean(projectId) && options.enabled !== false,
    staleTime: 30_000,
  });
}

export function useUpdateBrowserDefaults(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: BrowserSettingsInput) => updateBrowserDefaults(projectId, settings),
    onSuccess: (data) => queryClient.setQueryData(sessionBrowserKeys.defaults(projectId), data),
  });
}
