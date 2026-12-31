import { useToast } from '@/components/kortix/toast-provider';
import type { ProjectHomeSubmit } from '@/components/session/ProjectHome';
import type { SessionConnectError } from '@/lib/session/session-issue';
import { log } from '@/lib/logger';
import { requestPushPermissionOnce } from '@/lib/notifications/registration';
import { listCreatedSession, useCreateProjectSession } from '@/lib/projects/hooks';
import type { AttachedFile } from '@/lib/session/attachments';
import { draftKey } from '@/lib/session/composer-draft';
import { newSessionCreateInput } from '@/lib/session/new-session-input';
import { clearComposerDraftIfSent } from '@/stores/composer-draft-store';
import { getProjectSession } from '@kortix/sdk';
import { createSessionCommitted, newConfigPrompt, splitPastedContent } from '@kortix/shared';
import { useQueryClient } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import type React from 'react';
import { useCallback, useRef, useState } from 'react';

/**
 * The project-home send flow (the dashboard send), lifted out of ProjectScreen:
 * a send on the project home creates the project session with the composer's
 * first prompt and drops the screen into the connecting state, where the
 * connect engine (`useProjectSessionConnect`) takes over. Owns nothing else:
 * the connect pieces it drives arrive through `connect`.
 */
export function useProjectHomeSend(
  projectId: string,
  connect: {
    refreshSessionLists: () => void;
    firstPromptRef: React.RefObject<Record<string, { text: string; files: AttachedFile[] }>>;
    navigateToSession: (sessionId: string | null) => void;
    setConnectError: React.Dispatch<React.SetStateAction<SessionConnectError | null>>;
    erroredSessionRef: React.RefObject<string | null>;
    freshSessionIdRef: React.RefObject<string | null>;
    setConnectingProjectSessionId: React.Dispatch<React.SetStateAction<string | null>>;
    showUpgradeForError: (error: unknown) => boolean;
  },
) {
  const {
    refreshSessionLists,
    firstPromptRef,
    navigateToSession,
    setConnectError,
    erroredSessionRef,
    freshSessionIdRef,
    setConnectingProjectSessionId,
    showUpgradeForError,
  } = connect;
  // Simplified project-home send flow (ported from web 3f150e0). Creates a
  // project session with the first prompt and drops into the connecting
  // state — the effect provisions and opens it once ready. Resolves `true`
  // once the session exists, `false` on any failure (ProjectHome then keeps
  // the draft and hands its uploads back to the composer).
  const [isDashboardSending, setIsDashboardSending] = useState(false);
  const sendingRef = useRef(false);
  const createProjectSession = useCreateProjectSession(projectId);
  const queryClient = useQueryClient();
  const toast = useToast();

  const handleDashboardSend = useCallback(
    async ({
      text,
      files,
      fileParts,
      model,
      picks,
      agent,
      artifact,
    }: ProjectHomeSubmit): Promise<boolean> => {
      if (!projectId || sendingRef.current) return false;
      if (!text.trim() && files.length === 0) return false;

      sendingRef.current = true;
      setIsDashboardSending(true);
      try {
        // Files are already uploaded (ProjectHome's `useComposerAttachments`)
        // and ride the create as `pending_prompt.parts`, which the server
        // delivers once the runtime is up. The model is baked in at create.
        // A thinking level cannot ride `initial_prompt` (it carries text only),
        // so a send with a level uses `pending_prompt` too
        // (`lib/session/new-session-input.ts`).
        const hasFiles = files.length > 0;
        // The client mints the id (web parity, COR-185), so a create that
        // committed without an answer is read back and used, now or on the
        // re-send, instead of a second session. Created FIRST, then the connecting state
        // below: a failed create never shows a live-looking session. The
        // composer's send slot shows the spinner meanwhile.
        const mintedId = Crypto.randomUUID();
        const input = newSessionCreateInput({
          sessionId: mintedId,
          text,
          fileParts,
          fileNames: files.map((f) => f.name),
          model,
          picks,
          agent,
          artifact,
        });
        const sessionId = await createSessionCommitted(
          projectId,
          {
            create: (body) => createProjectSession.mutateAsync(body),
            read: async (id) => {
              const row = await getProjectSession(projectId, id, { showErrors: false });
              // A create that committed without an answer: listed now, like
              // one that answered (`useCreateProjectSession`).
              listCreatedSession(queryClient, projectId, row);
              return row;
            },
          },
          { ...input, session_id: mintedId },
        );
        // The lists learn of the new session now, not at their next poll —
        // also after a create that committed without an answer (`createSessionCommitted`).
        refreshSessionLists();
        // The loading page's first message and file tiles, and "Back to
        // project"'s draft restore, all key off this. An image-only send
        // sets it too, so the loading page shows the photo.
        if (text.trim() || hasFiles) {
          firstPromptRef.current[sessionId] = { text: text.trim(), files };
        }
        // Enter the connecting state — the effect drives provisioning and opens
        // the server-created session once ready. Set connecting BEFORE clearing
        // the active session (a send from a thread's Agent tab `+` runs while
        // `view` is mounted): `isHome` must never momentarily flip true and pop
        // `ProjectViewRoute`.
        setConnectError(null);
        erroredSessionRef.current = null;
        freshSessionIdRef.current = sessionId;
        setConnectingProjectSessionId(sessionId);
        navigateToSession(null);
        // The session holds the prompt now: drop the home's saved draft
        // (COR-143). Cancel hands the text back through `initialDraft`.
        // The saved draft is the typed text only: compare it without the paste tiles.
        clearComposerDraftIfSent(draftKey({ kind: 'project', projectId }), splitPastedContent(text).text);
        // The first send asks for notification permission, once per install.
        void requestPushPermissionOnce();
        return true;
      } catch (err) {
        if (showUpgradeForError(err)) return false;
        const message = err instanceof Error ? err.message : 'Failed to start session';
        log.error('❌ [Project] Home send failed:', message);
        toast.error(message);
        return false;
      } finally {
        sendingRef.current = false;
        setIsDashboardSending(false);
      }
    },
    [
      projectId,
      createProjectSession,
      queryClient,
      navigateToSession,
      showUpgradeForError,
      toast,
      refreshSessionLists,
      firstPromptRef,
      setConnectError,
      erroredSessionRef,
      freshSessionIdRef,
      setConnectingProjectSessionId,
    ],
  );

  // The model sheet's Agent tab `+` (thread and home alike): a new session on
  // the shared "configure a new agent" prompt, web's Agents page "New". Same
  // create + connecting path as a project-home send.
  const handleCreateAgent = useCallback(() => {
    void handleDashboardSend({
      text: newConfigPrompt('agent'),
      files: [],
      fileParts: [],
      model: null,
      picks: null,
      agent: null,
    });
  }, [handleDashboardSend]);
  return { isDashboardSending, handleDashboardSend, handleCreateAgent };
}
