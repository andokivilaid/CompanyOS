'use client';

import { isAbortError, startReplyTiming, type ProjectSession } from '@kortix/sdk';
import {
  qk,
  removeCachedProjectSession,
  upsertCachedProjectSession,
  writeStartStash,
} from '@kortix/sdk/react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

import type { DraftScope } from '../../session/composer/draft/composer-draft';
import { useTranslations } from '../../i18n';
import { useNewProjectSession } from '../../internal/hooks/projects/use-new-project-session';
import { type UiViewer, useUiViewer } from '../../providers/ui-provider';
import { errorToast } from '../../primitives/toast';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import type { AttachedFile } from '../../session/composer/session-chat-input';
import { useFirstPromptPreviewStore } from '../../session/composer/stores/session-composer-handoff-store';
import { promptFileParts } from '../../session/composer/uploaded-file-refs';
import { useUploadWait } from '../../session/composer/use-upload-wait';
import { handoffHomeComposerFocus } from '../../session/composer/draft/home-composer-focus-handoff';
import { buildNewSessionCreateInput } from './new-session-create';
import type { ProjectHomeSendOptions } from './project-home';

export interface UseProjectHomeSendOptions {
  /**
   * Runs first on every send. Throw to refuse it: the composer keeps the draft.
   * apps/web checks the account's billing state here.
   */
  beforeSend?: () => Promise<void>;
  /**
   * A channel or DM composer: file each send in this space as a new thread.
   * The page stays: `onOpen(sessionId)` runs instead of the navigation.
   */
  space?: {
    spaceId: string;
    onOpen: (sessionId: string) => void;
    /** The new thread's id the instant Enter is pressed (the create keeps it): a chat opens its thread from here. */
    onCreating?: (sessionId: string) => void;
  };
  /** The space (session group, flag `session_groups`) each new session is filed in; null or absent: none. */
  groupId?: string | null;
}

/**
 * The project home composer's send: create the session (with the prompt as
 * its first message when the uploads are done), open it, and show the
 * message on its first frame. `ProjectHome` uses it when the host passes no
 * `onSend`.
 */
export function useProjectHomeSend(projectId: string, { beforeSend, space, groupId }: UseProjectHomeSendOptions = {}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const newSession = useNewProjectSession(projectId);
  const queryClient = useQueryClient();
  const viewer = useUiViewer();
  // Composer sending state: spans Enter → create confirmed → navigation. Reset
  // only on create failure (success navigates this page away).
  const [sending, setSending] = useState(false);
  const creatingRef = useRef(false);
  const { whenReady, cancelSend } = useUploadWait();
  const draftHandoffScope = useRef<DraftScope | null>(null);

  const send = useCallback(
    async (
      text: string,
      files: AttachedFile[] | undefined,
      options?: ProjectHomeSendOptions,
      attachments?: AttachmentSubmission,
    ) => {
      if (!text.trim() && !files?.length) return;
      // A follow-up belongs to the session being created. Refuse it so the
      // composer restores the draft for the navigation handoff.
      if (!space && creatingRef.current) throw new Error('Session creation in progress');
      creatingRef.current = true;
      try {
        await beforeSend?.();
      } catch (error) {
        creatingRef.current = false;
        throw error;
      }

      // Identical create-first path to every other new-session entry point: the
      // composer shows a sending spinner while its uploads finish and for the
      // create RTT (~one round trip), then navigates into the instant shell.
      // Bind the chosen agent at session birth so `project_sessions.agent_name`
      // is honest from turn one (see buildNewSessionCreateInput).
      setSending(true);
      // The prompt rides in the create, so the create waits for its uploads.
      // Until it is accepted the draft stays in this composer, locked, and its
      // saved copy stays stored: a reload finds the draft, and a failed upload
      // refuses the send, so the composer gets its text and files back with the
      // failed file's Retry. Nothing else holds the prompt before the server does.
      const sentAtMs = Date.now();
      let parts: ReturnType<typeof promptFileParts> = [];
      try {
        parts = promptFileParts(files, await whenReady(attachments));
      } catch (error) {
        // Cancel is the person's own act: the draft is back, nothing went wrong.
        if (!isAbortError(error)) errorToast(error instanceof Error ? error.message : tI18nComplete.raw('texta9c0123d9962'));
        creatingRef.current = false;
        setSending(false);
        throw error;
      }
      // The connector gate keeps this submission pending until retry or cancel.
      let optimisticId: string | null = null;
      await new Promise<string>((resolve, reject) => {
        newSession({
          deferConnectorRecovery: true,
          // A space draws the new thread the instant Enter is pressed; the
          // create's server row replaces it in place (same id).
          onCreating: space
            ? (id) => {
                optimisticId = id;
                seedOptimisticThread(queryClient, {
                  projectId,
                  spaceId: space.spaceId,
                  sessionId: id,
                  text,
                  agent: options?.agent ?? null,
                  viewer,
                  sentAtMs,
                });
                space.onCreating?.(id);
              }
            : undefined,
          create: {
            ...buildNewSessionCreateInput(options),
            // No space: a regular session, filed in no space under `chat` too.
            space_id: space ? space.spaceId : null,
            ...(groupId ? { group_id: groupId } : {}),
            pending_prompt: {
              text,
              agent: options?.agent ?? null,
              model: options?.model ?? null,
              variant: options?.variant ?? null,
              attachment_names:
                files?.map((file) => (file.kind === 'local' ? file.file.name : file.filename)) ?? [],
              ...(parts.length > 0 ? { parts: [{ type: 'text' as const, text }, ...parts] } : {}),
            },
          },
          scope: options?.scope,
          // Create failed (already surfaced by the hook). Reject so the
          // composer restores its submitted draft and keeps every handle.
          onError: () => {
            if (optimisticId) removeCachedProjectSession(queryClient, projectId, optimisticId);
            creatingRef.current = false;
            setSending(false);
            reject(new Error('Session creation failed'));
          },
          onNavigate: (sessionId) => {
            if (!space) {
              draftHandoffScope.current = { kind: 'session', sessionId };
              if (viewer?.id) handoffHomeComposerFocus(sessionId, viewer.id);
            }
            // PICKS only: the prompt is already a durable inbox row via
            // create.pending_prompt above. The session page's `migrateStash`
            // hands this stash off onto the resolved runtime session.
            writeStartStash(sessionId, {
              prompt: '',
              agent: options?.agent ?? null,
              model: options?.model ?? null,
              variant: options?.variant ?? null,
            });
            // The prompt rode in the create: time its reply from the Enter key.
            startReplyTiming({ projectId, sessionId, first: true, enterAtMs: sentAtMs, messages: [] });
            // RENDER-only copy for the boot shell, so the bubble is on screen
            // from the session page's first frame.
            useFirstPromptPreviewStore.getState().setFirstPromptPreview(sessionId, text, files ?? []);
            // A space opens the thread beside its timeline (a gate Retry too).
            space?.onOpen(sessionId);
            // A space's session lists (the sidebar section, the space page) do not refetch on focus: show the new row now.
            if (groupId) void queryClient.invalidateQueries({ queryKey: [...qk.project.sessionsScope(projectId), 'list-paged'] });
            resolve(sessionId);
          },
        });
      });
      // A space composer stays on screen: it is ready for the next message.
      if (space) {
        creatingRef.current = false;
        setSending(false);
      }
      attachments?.release();
    },
    [beforeSend, space, groupId, newSession, projectId, tI18nComplete, queryClient, viewer, whenReady],
  );

  return { send, sending, cancelSend, draftHandoffScope };
}

/**
 * The new thread's row in its space's cached list, before the create POST: the
 * viewer as its author (avatar and name, never only an email), the prompt as
 * its message, and `provisioning`, so the "is working" line shows at once. An
 * in-flight read of that list is cancelled first: it was sent before this row
 * existed and would drop it when it lands.
 */
function seedOptimisticThread(
  queryClient: QueryClient,
  {
    projectId,
    spaceId,
    sessionId,
    text,
    agent,
    viewer,
    sentAtMs,
  }: {
    projectId: string;
    spaceId: string;
    sessionId: string;
    text: string;
    agent: string | null;
    viewer: UiViewer | undefined;
    sentAtMs: number;
  },
): void {
  const prefix = qk.project.sessionsScope(projectId);
  void queryClient.cancelQueries({
    queryKey: prefix,
    predicate: (query) =>
      query.queryKey[prefix.length] === 'list-paged' &&
      (query.queryKey[prefix.length + 2] as { spaceId?: string } | undefined)?.spaceId === spaceId,
  });
  const name = viewer?.metadata?.full_name ?? viewer?.metadata?.name;
  const avatar = viewer?.metadata?.avatar_url;
  const at = new Date(sentAtMs).toISOString();
  const row: ProjectSession = {
    session_id: sessionId,
    account_id: '',
    project_id: projectId,
    space_id: spaceId,
    branch_name: '',
    base_ref: '',
    sandbox_provider: null,
    sandbox_id: null,
    sandbox_url: null,
    runtime_session_id: null,
    runtime_sessions: [],
    name: null,
    custom_name: null,
    agent_name: agent,
    status: 'provisioning',
    error: null,
    metadata: {},
    first_prompt: text,
    reply_count: 0,
    parent_session_id: null,
    created_by: viewer?.id ?? null,
    owner_email: viewer?.email ?? null,
    owner_name: typeof name === 'string' ? name : null,
    owner_avatar_url: typeof avatar === 'string' ? avatar : null,
    owner_type: 'user',
    initiator: { type: 'member', id: viewer?.id ?? null, label: null },
    is_owner: true,
    created_at: at,
    updated_at: at,
  };
  upsertCachedProjectSession(queryClient, projectId, row);
}
