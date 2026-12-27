/**
 * `POST /v1/computer/link`: the session daemon asks for its person's computer.
 *
 * Only a session-scoped sandbox credential reaches it (the class
 * `/v1/chrome/attach` takes). The session comes from the credential, never
 * from the body. Wire contract: packages/api-contract/src/computer-link.ts.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { COMPUTER_LINK_TICKET, COMPUTER_LINK_UNAVAILABLE } from '@kortix/api-contract/computer-link';
import { isSessionSandboxCredential } from '../middleware/session-sandbox-credential';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import type { AppEnv } from '../types';
import { requestComputerLink } from './service';

export const computerLinkApp = makeOpenApiApp<AppEnv>();

const LinkBodySchema = z
  .object({ ticket: z.string().regex(COMPUTER_LINK_TICKET) })
  .openapi('ComputerLinkRequest');

const LinkAnswerSchema = z
  .union([
    z.object({
      status: z.literal('linking'),
      computer: z.object({ name: z.string(), os: z.string() }),
    }),
    z.object({
      status: z.literal('unavailable'),
      reason: z.enum(COMPUTER_LINK_UNAVAILABLE),
      message: z.string(),
    }),
  ])
  .openapi('ComputerLinkAnswer');

/** The session and project of a session-scoped sandbox credential, or null. */
function sandboxSession(c: Context<AppEnv>): { sessionId: string; projectId: string } | null {
  if (!isSessionSandboxCredential(c)) return null;
  const sessionId = c.get('sessionId');
  const projectId = c.get('tokenProjectId');
  return sessionId && projectId ? { sessionId, projectId } : null;
}

export function registerComputerLinkRoutes(): void {
  computerLinkApp.openapi(
    createRoute({
      method: 'post',
      path: '/link',
      operationId: 'computer.link',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['computer'],
      summary: "Link the calling session to its person's computer (sandbox credential only)",
      description:
        "Asks the computer of the person a private session works for to dial the session's daemon " +
        '(`/kortix/link`). Every reason the session has no computer answers 200 `unavailable` with a ' +
        'message that names the fix. Only a session-scoped sandbox credential is accepted (403 otherwise). ' +
        'At most 12 requests per session per minute (429).',
      ...auth,
      request: { body: { content: { 'application/json': { schema: LinkBodySchema } } } },
      responses: {
        200: json(LinkAnswerSchema, 'The computer is linking, or why the session has none'),
        ...errors(400, 401, 403, 429, 502),
      },
    }),
    async (c) => {
      const session = sandboxSession(c);
      if (!session) return c.json({ error: 'computer link requires a session sandbox token' }, 403) as never;
      const result = await requestComputerLink({ ...session, ticket: c.req.valid('json').ticket });
      c.header('Cache-Control', 'no-store');
      if (result.status === 200) return c.json(result.answer, 200);
      if (result.status === 429) {
        c.header('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        return c.json({ error: 'Too many computer link requests for this session' }, 429) as never;
      }
      return c.json({ error: result.message }, 502) as never;
    },
  );
}
