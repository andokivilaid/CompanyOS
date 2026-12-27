import { createRoute, z } from '@hono/zod-openapi';
import { auth, errors, json } from '../../openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { assertProjectCapability, loadProjectForUser, loadVisibleSession, sessionIsTombstoned } from '../lib/access';
import { projectsApp } from '../lib/app';
import { recordClientPromptSteps } from '../speed/session-timings';

/** One step: whole milliseconds, at most a day. */
const StepMs = z.number().int().min(0).max(86_400_000);

const PromptTimingBody = z
  .object({
    message_id: z.string().min(1).max(128).optional().openapi({
      description: 'The prompt\'s message id, as the prompt POST answered it. Omit with `first: true`.',
    }),
    first: z.boolean().optional().openapi({
      description: 'The session\'s first prompt, sent with the session create (`pending_prompt`).',
    }),
    client_send_ms: StepMs.optional().openapi({ description: 'Enter → the prompt request left the browser (uploads, session create).' }),
    client_post_ms: StepMs.optional().openapi({ description: 'The prompt request left → its answer arrived.' }),
    client_visible_ms: StepMs.optional().openapi({ description: 'Enter → the reply\'s first content showed.' }),
  })
  .refine((body) => (body.first === true) !== (typeof body.message_id === 'string'), {
    message: 'Give exactly one of message_id and first: true.',
  });

export function registerSessionPromptTimingRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/sessions/{sessionId}/prompt-timings', tags: ['sessions'],
    operationId: 'sessions.prompt_timings.report',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'human',
    summary: 'Report the browser\'s steps of a prompt\'s time to first output',
    ...auth,
    description:
      'The browser\'s share of a prompt\'s speed record: each step in ms on the browser\'s own clock, from the Enter key. ' +
      'Only the person who sent the prompt may report it. 404 when this session has no record of that prompt by the caller.',
    request: {
      params: z.object({ workspaceId: z.string().uuid(), sessionId: z.string() }),
      body: { required: true, content: { 'application/json': { schema: PromptTimingBody } } },
    },
    responses: { 200: json(z.object({ ok: z.literal(true) }), 'Steps recorded'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId } = c.req.valid('param');
    const body = c.req.valid('json');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    if (callerKortixSessionId(c)) return c.json({ error: 'A person reports their own prompts' }, 403);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_READ);
    const visible = await loadVisibleSession(loaded, sessionId, null, null);
    if (!visible || sessionIsTombstoned(visible.row)) return c.json({ error: 'Not found' }, 404);
    const recorded = await recordClientPromptSteps({
      projectId,
      sessionId,
      messageId: body.first ? null : (body.message_id ?? null),
      personId: loaded.userId,
      steps: {
        client_send_ms: body.client_send_ms,
        client_post_ms: body.client_post_ms,
        client_visible_ms: body.client_visible_ms,
      },
    });
    if (!recorded) return c.json({ error: 'No record of this prompt by you' }, 404);
    return c.json({ ok: true as const }, 200);
  });
}
