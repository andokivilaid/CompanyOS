// `POST /:workspaceId/sessions/:sessionId/task-notices`: a session's own box
// wakes its session (a background job finished, a Monitor saw an event).
// Called only by the session's daemon with its session sandbox credential
// (`KORTIX_TOKEN`); the auth middleware pins the token's project to the URL's,
// this file pins its session. Logic: `../task-notice.ts`.
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { isSessionSandboxCredential } from '../../middleware/session-sandbox-credential';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { projectsApp } from '../lib/app';
import { postTaskNotice } from '../task-notice';

const params = z.object({ workspaceId: z.string().uuid(), sessionId: z.string().min(1).max(128) });
const body = z.object({
  /** The Monitor's id (`m<n>-<base36 time>`). */
  monitor_id: z.string().regex(/^m\d+-[0-9a-z]+$/).max(64),
  /** The plain-language description the agent gave the Monitor. */
  description: z.string().min(1).max(500),
  /** `lines`: it printed `lines`; `ended`: it exited (`exit_code`); `expired`: its deadline stopped it (`after_s`); `failed`: it could not start (`error`). */
  event: z.enum(['lines', 'ended', 'expired', 'failed']),
  lines: z.array(z.string().max(4_000)).max(100).optional(),
  exit_code: z.number().int().nullable().optional(),
  after_s: z.number().int().min(0).max(86_400).optional(),
  error: z.string().max(2_000).optional(),
  /** The box's idempotency key (`<monitor id>:<seq>`); a repeat is `deduped`. */
  key: z.string().min(1).max(200),
}).strict();

/** The caller is this session's own box: its session sandbox credential, bound to `sessionId`. */
const isOwnBox = (c: Context, sessionId: string) =>
  isSessionSandboxCredential(c) && c.get('sessionId') === sessionId && Boolean(c.get('accountId'));

export function registerTaskNoticesRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/sessions/{sessionId}/task-notices', tags: ['sessions'],
    operationId: 'sessions.task_notices.create',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    summary: 'Wake a session from its own box with a task notice',
    description:
      'The session sandbox credential of `:sessionId` only. The API writes the Monitor notice from the fields; it reaches the model as a platform notice: ' +
      'coalesced with the session\'s other waiting notices, read by a running turn at its next step, else a new turn, waking a stopped box. ' +
      '`key` is the box\'s idempotency key: a repeat answers `deduped: true` and adds nothing.',
    ...auth,
    request: { params, body: { required: true, content: { 'application/json': { schema: body } } } },
    responses: { 202: json(z.object({ deduped: z.boolean() }), 'Queued, or a repeat of a queued key'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { sessionId } = c.req.valid('param');
    if (!isOwnBox(c, sessionId)) return c.json({ error: "Only the session's own box posts its task notices", code: 'not_this_session' }, 403);
    const input = c.req.valid('json');
    const result = await postTaskNotice({
      projectId: workspaceIdParam(c),
      accountId: c.get('accountId') as string,
      sessionId,
      // The person the session token acts for, as `peer-messages` reads it.
      actorUserId: (c.get('userId') as string | undefined) || null,
      event: {
        monitorId: input.monitor_id,
        description: input.description,
        kind: input.event,
        ...(input.lines ? { lines: input.lines } : {}),
        ...(input.exit_code !== undefined ? { exitCode: input.exit_code } : {}),
        ...(input.after_s !== undefined ? { afterSeconds: input.after_s } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      },
      key: input.key,
    });
    if (!result) return c.json({ error: 'Session not found' }, 404);
    return c.json(result, 202);
  });
}
