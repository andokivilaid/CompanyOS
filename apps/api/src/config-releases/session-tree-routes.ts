/**
 * The session tree routes (One Tree Plan P2): a box brings its copy of the
 * workspace repository up to date.
 *
 * POST /v1/workspaces/:workspaceId/sessions/:sessionId/config-tree
 *   What changed since the version the box holds, or the whole tree.
 * GET /v1/workspaces/:workspaceId/sessions/:sessionId/config-tree/archive
 *   The files of that answer, `302` to a signed store URL or streamed.
 *
 * The one caller is the session's own sandbox credential: anyone else gets
 * 403. Both answer 404 while `config_one_tree` is off, as an API without the
 * routes does.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { SESSION_TREE_BUILDING_CODE, SESSION_TREE_MOVED_CODE, SESSION_TREE_TOO_LARGE_CODE, type SessionTreeRequest } from '@kortix/shared/workspace-tree';
import type { Context } from 'hono';
import { config } from '../config';
import { PROJECT_ACTIONS } from '../iam';
import { logger } from '../lib/logger';
import { isSessionSandboxCredential } from '../middleware/session-sandbox-credential';
import { auth, errors, json } from '../openapi';
import { projectsApp } from '../projects/surface';
import { workspaceIdParam } from '../shared/route-params';
import { isUuid } from '../shared/validate';
import { gitProject, sandboxSession } from './sandbox-session';
import { publicDownloadTarget } from './serve-archive';
import { sessionTree, sessionTreeArchive, SessionTreeBuildingError, SessionTreeTooLargeError } from './session-tree';
import { CONFIG_ARCHIVE_URL_TTL_SECONDS } from './store';

const NOT_FOUND = { error: 'Not found' };
const params = z.object({ workspaceId: z.string(), sessionId: z.string() });

/** The caller's own session, or the refusal. */
async function ownSession(c: Context) {
  const projectId = workspaceIdParam(c);
  const sessionId = c.req.param('sessionId') ?? '';
  if (!isUuid(projectId) || !isUuid(sessionId)) return { refusal: c.json(NOT_FOUND, 404) };
  if (!isSessionSandboxCredential(c)) return { refusal: c.json({ error: "Only the session's own sandbox reads its tree." }, 403) };
  const resolved = await sandboxSession(c, projectId, sessionId);
  if (!resolved.ok) return { refusal: c.json({ error: resolved.error }, resolved.status) };
  return { asked: { project: gitProject(resolved.value.project), session: resolved.value.session }, base: `/v1/workspaces/${projectId}/sessions/${sessionId}/config-tree/archive` };
}

/** The refusals both routes share; rethrows the rest (a config volume outage is a 503 of the app's error handler). */
function refusal(c: Context, error: unknown): Response {
  if (error instanceof SessionTreeBuildingError) {
    logger.info('[config-releases] session tree still building; the box asks again', { projectId: workspaceIdParam(c), sessionId: c.req.param('sessionId') });
    return c.json({ error: error.message, code: SESSION_TREE_BUILDING_CODE, retryable: true }, 503, { 'Retry-After': '3' });
  }
  if (error instanceof SessionTreeTooLargeError) return c.json({ error: error.message, code: SESSION_TREE_TOO_LARGE_CODE, files: error.files, bytes: error.bytes }, 413);
  throw error;
}

async function answerTree(c: Context, request: SessionTreeRequest): Promise<Response> {
  const own = await ownSession(c);
  if (own.refusal) return own.refusal;
  try {
    const answer = await sessionTree(own.asked, request, (query) => `${own.base}?${query}`);
    return answer ? c.json(answer) : c.json(NOT_FOUND, 404);
  } catch (error) {
    return refusal(c, error);
  }
}

export function registerSessionTreeRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/config-tree',
      operationId: 'sessions.config_tree.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
      'x-kortix-exposure': 'internal',
      tags: ['sessions'],
      summary: "The files of the workspace a session's agent may read",
      ...auth,
      request: { params, body: { content: { 'application/json': { schema: z.object({ since: z.string().optional(), view: z.string().optional() }) } }, required: false } },
      responses: { 200: json(z.any(), 'Nothing new, the changes, or the whole tree'), ...errors(400, 403, 404, 413, 503) },
    }),
    async (c) => answerTree(c, c.req.valid('json') ?? {}) as any,
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/config-tree/archive',
      operationId: 'sessions.config_tree.archive',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_READ,
      'x-kortix-exposure': 'internal',
      tags: ['sessions'],
      summary: "Download the files of a session's tree",
      ...auth,
      request: { params, query: z.object({ version: z.string(), view: z.string(), since: z.string().optional() }) },
      responses: {
        200: { description: 'The files', content: { 'application/gzip': { schema: z.any() } } },
        302: { description: 'Redirect to a signed store URL' },
        ...errors(400, 403, 404, 409, 413, 503),
      },
    }),
    async (c) => {
      const own = await ownSession(c);
      if (own.refusal) return own.refusal;
      const { version, view, since } = c.req.valid('query');
      try {
        const found = await sessionTreeArchive(own.asked, { version, view, since: since ?? null }, (signed) => publicDownloadTarget(signed, config.KORTIX_CONFIG_ARCHIVE_PUBLIC_URL), CONFIG_ARCHIVE_URL_TTL_SECONDS);
        if (!found) return c.json(NOT_FOUND, 404);
        if (found === 'moved') return c.json({ error: "The session's tree moved. Ask for it again.", code: SESSION_TREE_MOVED_CODE }, 409);
        if ('redirect' in found) return new Response(null, { status: 302, headers: { Location: found.redirect, 'Cache-Control': 'no-store' } });
        return new Response(found.archive as unknown as BodyInit, { headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(found.archive.byteLength), 'Cache-Control': 'private, no-store' } });
      } catch (error) {
        return refusal(c, error);
      }
    },
  );
}
