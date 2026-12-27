import { ApiError } from '../http/api/errors';
import { mintWireMessageId } from '../session/wire-message-id';

import * as P from '../rest/projects-client';

import type { SessionBindingContext } from './session-context';
import type { SessionModel } from './session-shared';
export function bindSessionActionsSecurity(ctx: SessionBindingContext) {
  return {
    scope: () => P.getWorkspaceSessionScope(ctx.projectId, ctx.sessionId),
    providerSecretPool: {
      list: () => P.listSessionProviderSecretPools(ctx.projectId, ctx.sessionId),
      get: (providerId: string) =>
        P.getSessionProviderSecretPool(ctx.projectId, ctx.sessionId, providerId),
      set: (providerId: string, secretIds: string[] | null) =>
        P.setSessionProviderSecretPool(ctx.projectId, ctx.sessionId, providerId, secretIds),
    },
    /** Re-scope a running session — set semantics; see setProjectSessionScope. */
    rescope: (scope: P.SessionScopeInput) =>
      P.setWorkspaceSessionScope(ctx.projectId, ctx.sessionId, scope),
    /** The agent `send` names from now on; an agent other than the session's switches the session to it (as `switchAgent`). */
    setAgent: (agent: string | undefined) => {
      ctx.agent = agent;
    },
    /**
     * Provision/resume if needed, then put a text prompt in this session's
     * durable inbox (`POST .../prompts`), the path every other producer
     * uses. Resolves when the prompt is durable, not when the turn ends: the
     * reply arrives on `stream()` and in the transcript. A per-call
     * `model` overrides the sticky setModel choice for this message only. An
     * agent other than the session's switches the session first (the server's
     * one switch, KRTX-5912): every later prompt runs it, and a refused switch
     * (`409 SESSION_BUSY`) queues nothing.
     */
    send: async (text: string, opts?: { model?: SessionModel; agent?: string }) => {
      await ctx.ensureReady();
      const model = opts?.model ?? ctx.model ?? (await ctx.persistedPromptDefaults()).model;
      // Named only when this call or `setAgent` picks one. Otherwise the
      // server runs the session's saved agent: naming a cached copy of it
      // would switch back a session another client switched.
      const agent = opts?.agent ?? ctx.agent;
      // Minted with no transcript to place it against, so the server places
      // it at delivery (`remintOnDelivery`), as the CLI does.
      const messageId = mintWireMessageId();
      const result = await P.createSessionPrompt(ctx.projectId, ctx.sessionId, {
        clientMessageId: messageId,
        messageId,
        remintOnDelivery: true,
        parts: [{ type: 'text', text }],
        clientSentAtMs: Date.now(),
        ...(model || agent ? { overrides: { ...(model ? { model } : {}), ...(agent ? { agent } : {}) } } : {}),
      });
      if (result.state === 'failed') {
        throw new ApiError('This prompt was refused: its earlier delivery already failed.', { code: 'PROMPT_FAILED' });
      }
      return result;
    },
  };
}
