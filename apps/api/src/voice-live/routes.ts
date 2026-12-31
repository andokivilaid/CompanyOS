/**
 * `POST /v1/voice/live`: a session's voice relay asks which speech serves its
 * call. Only a session-scoped sandbox credential reaches it, and the session
 * comes from the credential, never from a body.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { isSessionSandboxCredential } from '../middleware/session-sandbox-credential';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { bearerToken } from '../shared/bearer-token';
import type { AppEnv } from '../types';
import { voiceLive } from './service';

export const voiceLiveApp = makeOpenApiApp<AppEnv>();

const AnswerSchema = z
  .union([
    z.object({ engine: z.literal('managed') }),
    z.object({
      engine: z.literal('gemini'),
      token: z.string().openapi({ description: 'A Gemini ephemeral token: one new Live session with `model`.' }),
      model: z.string(),
      expires_at: z.string(),
    }),
    z.object({ engine: z.literal('unavailable'), message: z.string() }),
  ])
  .openapi('VoiceLiveAnswer');

export function registerVoiceLiveRoutes(): void {
  voiceLiveApp.openapi(
    createRoute({
      method: 'post',
      path: '/live',
      operationId: 'voice.live',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['voice'],
      summary: "Choose the speech of the calling session's voice call (sandbox credential only)",
      description:
        "`managed`: Kortix's managed speech serves. `gemini`: the workspace's own Google API key serves, " +
        'and the answer holds a short-lived token for one Gemini Live session, never the key. ' +
        '`unavailable`: neither, with a message that names the fix. Only a session-scoped sandbox ' +
        'credential is accepted (403 otherwise). At most 20 requests per session per minute (429).',
      ...auth,
      responses: { 200: json(AnswerSchema, 'The speech that serves the call'), ...errors(401, 403, 429) },
    }),
    async (c) => {
      const sessionId = isSessionSandboxCredential(c) ? c.get('sessionId') : undefined;
      const token = bearerToken(c.req.header('authorization'));
      if (!sessionId || !token) return c.json({ error: 'voice requires a session sandbox token' }, 403) as never;
      const result = await voiceLive({ token, sessionId });
      c.header('Cache-Control', 'no-store');
      if (result.status === 401) return c.json({ error: 'Invalid token' }, 401) as never;
      if (result.status === 429) {
        c.header('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        return c.json({ error: 'Too many voice requests for this session' }, 429) as never;
      }
      return c.json(result.answer, 200);
    },
  );
}
