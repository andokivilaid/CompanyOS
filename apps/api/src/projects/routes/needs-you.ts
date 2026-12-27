/**
 * Needs you: `GET /v1/workspaces/:workspaceId/needs-you` for every workspace.
 *
 * The route reads who calls and what they may do, then hands plain values to
 * `projects/lib/needs-you/service.ts`. Wire contract: @kortix/api-contract
 * needs-you.ts. A bad `tz`, `session`, `bot` or `cursor`: `400 needs_you_invalid`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { NEEDS_YOU_LIMITS, NeedsYouResponseSchema } from '@kortix/api-contract';
import { canonicalAgentName } from '@kortix/shared';
import { actorOf } from '../../iam/actor';
import { auth, errors, json, queryText } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { isUuid } from '../../shared/validate';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { decodeNeedsYouCursor, isTimeZone, startOfDay } from '../lib/needs-you/map';
import { listNeedsYou } from '../lib/needs-you/service';
import { needsYouCallerOf } from '../lib/http-needs-you-caller';

const BOT_SLUG_MAX = 64;

export function registerNeedsYouRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/needs-you',
      operationId: 'needs_you.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'List what waits on the caller',
      description:
        'Open questions, permission asks, connector approvals, colleague access asks, access requests, requests to join the workspace, review items, change requests and goals that wait on the caller, ' +
        `newest first (at most ${NEEDS_YOU_LIMITS.items_max}), and what the caller resolved since the start of the day (at most ${NEEDS_YOU_LIMITS.resolved_max}). ` +
        'Only items the caller may decide, by each store\'s own rule. Each item names the agent that asked and the Bot it belongs to. ' +
        '`total` and `review_total` count what the filters keep, before paging.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z
          .object({
            cursor: queryText('Open items after the previous page. Use next_cursor with the same filters.'),
            bot: queryText('Only the items of this Bot (a primary agent slug).'),
            session: queryText('Only what this session (a UUID), or a session it started, waits on you for.'),
            tz: queryText('An IANA time zone for the start of the day of `resolved_today`. Default UTC. An unknown zone is a 400.'),
          })
          .passthrough(),
      },
      responses: { 200: json(NeedsYouResponseSchema, 'What waits on the caller'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c) ?? '';
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const cursor = c.req.query('cursor');
      const after = cursor ? decodeNeedsYouCursor(cursor) : null;
      if (cursor && !after) return c.json({ error: 'Invalid page cursor.', code: 'needs_you_invalid' }, 400);
      const tz = c.req.query('tz')?.trim() || null;
      if (tz && !isTimeZone(tz)) return c.json({ error: `"${tz.slice(0, 64)}" is not an IANA time zone.`, code: 'needs_you_invalid' }, 400);
      const rawBot = c.req.query('bot')?.trim() || null;
      if (rawBot && rawBot.length > BOT_SLUG_MAX) return c.json({ error: 'bot is not an agent slug.', code: 'needs_you_invalid' }, 400);
      const bot = rawBot ? canonicalAgentName(rawBot) : null;

      const session = c.req.query('session')?.trim() || null;
      if (session && !isUuid(session)) return c.json({ error: 'session is not a session id.', code: 'needs_you_invalid' }, 400);

      const [caller, actor] = await Promise.all([needsYouCallerOf(c, loaded), actorOf(c, loaded.row.accountId)]);
      const body = await listNeedsYou({
        project: loaded.row,
        after,
        dayStart: startOfDay(new Date(), tz),
        bot,
        session,
        // The request's own actor gates which Bots an item may name (a session credential's agent scope included).
        caller: { ...caller, actor },
      });
      return c.json(body, 200);
    },
  );
}
