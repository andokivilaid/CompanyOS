import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { MAX_DRIVE_REQUEST_BYTES } from '../../drives/limits';
import { DriveStorageError } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json } from '../../openapi';
import { isUuid } from '../../shared/validate';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { guardSession } from '../lib/http-session-access';
import {
  findWorkspaceFiles,
  listWorkspaceFiles,
  makeWorkspaceFolder,
  moveWorkspaceFile,
  readWorkspaceFile,
  removeWorkspaceFile,
  statWorkspaceFile,
  workspaceVolumeView,
  WorkspaceVolumeFilesError,
  writeWorkspaceFile,
} from '../lib/workspace-volume-files';

// A session's Workspace Volume: the Platinum volume every box of the session
// mounts at /workspace, as files the API reads and writes without a box
// (projects/lib/workspace-volume-files.ts). Who may use it is who may use the
// session's files through its box: reads require visibility; writes also
// require project.session.start. A credential
// bound to another session only reads, as at the sandbox proxy.

const Params = z.object({ workspaceId: z.string(), sessionId: z.string() });
const base = '/{workspaceId}/sessions/{sessionId}/workspace-volume';

const VolumeSchema = z.object({
  name: z.string().describe('The Platinum volume, `kws-<session_id>`.'),
  region: z.string().nullable().describe('Its Platinum region; null is the home region.'),
  mount: z.literal('/workspace').describe('Where every box of the session mounts it.'),
  box: z
    .enum(['none', 'stopped', 'running'])
    .describe('`none`: no box mounts it. `stopped`: a stopped or failed box mounts it. `running`: a box is starting or running: it holds the live copy.'),
  writable: z
    .boolean()
    .describe('True when writes go to the volume now. False while a box runs, while a stopped box mounts a `git` volume, or until a stopped box’s last writes are merged: write through the box then.'),
});

const EntrySchema = z.object({
  name: z.string(),
  path: z.string().describe('The path in the box: `/workspace/…`.'),
  type: z.enum(['file', 'directory']),
  size: z.number(),
  mtime: z.number().describe('Milliseconds since the epoch.'),
});

const WriteSchema = z.object({ path: z.string(), size: z.number(), version: z.string().optional() });

/** Every refusal these routes answer: the gates, the path rules, storage (`DriveStorageError`), the body caps. */
type RefusalStatus = 400 | 403 | 404 | 409 | 413 | 422 | 429 | 503;
const ERRORS = errors(400, 401, 403, 404, 409, 413, 415, 422, 429, 503);
interface Refusal {
  status: RefusalStatus;
  body: { error: string; code?: string };
  retryAfterSeconds?: number;
}
interface Gated {
  sessionId: string;
  metadata: unknown;
}

/** The session's metadata after the project and session gates, or the refusal. */
async function sessionFor(c: Context, write: boolean): Promise<Gated | Refusal> {
  const projectId = workspaceIdParam(c);
  const sessionId = c.req.param('sessionId') ?? '';
  if (!isUuid(sessionId)) return { status: 400, body: { error: 'Invalid session id' } };
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { status: 404, body: { error: 'Not found' } };
  const guard = await guardSession(c, loaded, sessionId, 'read');
  if (!guard.ok) return { status: guard.status, body: guard.code ? { error: guard.error, code: guard.code } : { error: guard.error } };
  const binding = callerKortixSessionId(c);
  if (write && binding && binding !== sessionId) {
    return { status: 403, body: { error: 'A session can only change its own workspace files', code: 'session_read_only' } };
  }
  if (write) await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_START);
  return { sessionId, metadata: guard.session.row.metadata };
}

/** A storage or volume refusal; anything else propagates (a 500). */
function refusalOf(err: unknown): Refusal {
  if (err instanceof WorkspaceVolumeFilesError) return { status: err.status, body: { error: err.message, code: err.code }, retryAfterSeconds: err.retryAfterSeconds };
  if (err instanceof DriveStorageError) {
    return { status: err.status, body: { error: err.message, ...(err.code ? { code: err.code } : {}) }, retryAfterSeconds: err.retryAfterSeconds };
  }
  throw err;
}

function refuse(c: Context, refusal: Refusal) {
  if (refusal.retryAfterSeconds !== undefined) c.header('retry-after', String(refusal.retryAfterSeconds));
  return c.json(refusal.body, refusal.status);
}

const isRefusal = (s: Gated | Refusal): s is Refusal => 'status' in s;

const meta = (operationId: string, summary: string, description: string, action: string = PROJECT_ACTIONS.PROJECT_READ) => ({
  operationId,
  'x-kortix-action': action,
  'x-kortix-exposure': 'agent' as const,
  tags: ['sessions'],
  summary,
  description,
  ...auth,
});

const PENDING = '409 `workspace_volume_sync_pending` (with `Retry-After`) while a box that stops or starts still saves its last writes: read again. 503 with the same code when storage failed to save them.';
const MOUNTED = '409 `workspace_volume_mounted` while a box runs, or until a stopped box’s last writes are merged: write through the box then.';

export function registerSessionWorkspaceVolumeRoutes(): void {
  // GET /v1/projects/:projectId/sessions/:sessionId/workspace-volume
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: base,
      ...meta(
        'sessions.workspace_volume.get',
        'The session’s Workspace Volume',
        'The Platinum volume every box of the session mounts at /workspace, whether a box mounts it now, and whether writes go to it now. 404 `no_workspace_volume` for a session that keeps its files on its box.',
      ),
      request: { params: Params },
      responses: { 200: json(VolumeSchema, 'Workspace Volume'), ...ERRORS },
    }),
    async (c) => {
      const s = await sessionFor(c, false);
      if (isRefusal(s)) return refuse(c, s);
      try {
        return c.json(await workspaceVolumeView(s.sessionId, s.metadata), 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // GET …/workspace-volume/files?path=
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: `${base}/files`,
      ...meta('sessions.workspace_volume.files.list', 'List a folder of the Workspace Volume', 'One folder level, folders first. `path` is a box path (`/workspace/src`) or relative to /workspace. While a box runs, its writes are committed to the volume first, so the listing is current. Never starts a box. ' + PENDING),
      request: { params: Params, query: z.object({ path: z.string().optional() }) },
      responses: { 200: json(z.object({ entries: z.array(EntrySchema) }), 'Folder entries'), ...ERRORS },
    }),
    async (c) => {
      const requestedAt = performance.now();
      const s = await sessionFor(c, false);
      if (isRefusal(s)) return refuse(c, s);
      try {
        return c.json({ entries: await listWorkspaceFiles(s.sessionId, s.metadata, c.req.query('path'), requestedAt) }, 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: `${base}/files/find`,
      ...meta('sessions.workspace_volume.files.find', 'Search the Workspace Volume', `Returns ranked workspace-relative paths for query, or UTF-8 regex matches for pattern. Searches a bounded portion of the current volume; never starts a box. ${PENDING}`),
      request: { params: Params, query: z.object({
        query: z.string().max(512).optional(),
        pattern: z.string().min(1).max(256).optional(),
        type: z.enum(['file', 'directory']).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }) },
      responses: { 200: json(z.union([z.array(z.string()), z.array(z.object({
        path: z.string(), lines: z.string(), line_number: z.number(), absolute_offset: z.number(),
        submatches: z.array(z.object({ start: z.number(), end: z.number() })),
      }))]), 'Ranked paths or text matches'), ...ERRORS },
    }),
    async (c) => {
      const requestedAt = performance.now();
      const s = await sessionFor(c, false);
      if (isRefusal(s)) return refuse(c, s);
      try {
        return c.json(await findWorkspaceFiles(s.sessionId, s.metadata, requestedAt, c.req.valid('query'), c.req.raw.signal), 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // GET …/workspace-volume/files/content?path=&download=
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: `${base}/files/content`,
      ...meta('sessions.workspace_volume.files.content.get', 'Download a file of the Workspace Volume', 'Raw bytes. `download=1` adds `Content-Disposition: attachment`. Honors `Range`. While a box runs, its writes are committed to the volume first. Never starts a box. ' + PENDING),
      request: { params: Params, query: z.object({ path: z.string(), download: z.string().optional() }) },
      responses: {
        200: { description: 'File bytes', content: { 'application/octet-stream': { schema: z.any() } } },
        416: { description: 'Unsatisfiable byte range' },
        206: { description: 'Partial file bytes', content: { 'application/octet-stream': { schema: z.any() } } },
        ...ERRORS,
      },
    }),
    async (c) => {
      const requestedAt = performance.now();
      const s = await sessionFor(c, false);
      if (isRefusal(s)) return refuse(c, s);
      try {
        if (c.req.method === 'HEAD') {
          const stat = await statWorkspaceFile(s.sessionId, s.metadata, c.req.valid('query').path, requestedAt);
          const headers = new Headers({
            'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
            'content-length': String(stat.size), 'accept-ranges': 'bytes',
          });
          if (stat.version) headers.set('etag', stat.version);
          return new Response(null, { headers });
        }
        const { path, response } = await readWorkspaceFile(s.sessionId, s.metadata, c.req.query('path'), requestedAt, c.req.header('range') ?? undefined);
        const headers = new Headers({ 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' });
        for (const h of ['content-length', 'content-range', 'etag', 'accept-ranges']) {
          const value = response.headers.get(h);
          if (value) headers.set(h, value);
        }
        const download = c.req.query('download');
        if (download === '1' || download === 'true') {
          headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.slice(path.lastIndexOf('/') + 1))}`);
        }
        return new Response(response.body, { status: response.status, headers });
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // PUT …/workspace-volume/files/content?path=&overwrite=
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: `${base}/files/content`,
      ...meta(
        'sessions.workspace_volume.files.content.put',
        'Write a file to the Workspace Volume',
        `The request body is the file, at most ${MAX_DRIVE_REQUEST_BYTES / 1024 / 1024} MiB. \`overwrite=false\` refuses an existing path (409). \`If-Match\` lands the write only on that version (409 \`file_changed\`). ${MOUNTED} Never starts a box.`,
        PROJECT_ACTIONS.PROJECT_SESSION_START,
      ),
      request: { params: Params, query: z.object({ path: z.string(), overwrite: z.string().optional() }) },
      responses: { 200: json(WriteSchema, 'Written'), ...ERRORS },
    }),
    async (c) => {
      const s = await sessionFor(c, true);
      if (isRefusal(s)) return refuse(c, s);
      const declared = Number(c.req.header('content-length') ?? NaN);
      const tooLarge: Refusal = { status: 413, body: { error: `One write carries at most ${MAX_DRIVE_REQUEST_BYTES / 1024 / 1024} MiB.`, code: 'payload_too_large' } };
      if (Number.isFinite(declared) && declared > MAX_DRIVE_REQUEST_BYTES) return refuse(c, tooLarge);
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (body.byteLength > MAX_DRIVE_REQUEST_BYTES) return refuse(c, tooLarge);
      const ifMatch = c.req.header('if-match');
      const mime = c.req.header('content-type');
      try {
        return c.json(await writeWorkspaceFile(s.sessionId, s.metadata, c.req.query('path'), body, { overwrite: c.req.query('overwrite') !== 'false', ...(ifMatch ? { ifMatch } : {}), ...(mime ? { mime } : {}) }), 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // POST …/workspace-volume/files/mkdir
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: `${base}/files/mkdir`,
      ...meta('sessions.workspace_volume.files.mkdir', 'Create a folder in the Workspace Volume', `With any missing parents; an existing folder is fine. ${MOUNTED}`, PROJECT_ACTIONS.PROJECT_SESSION_START),
      request: { params: Params, body: { content: { 'application/json': { schema: z.object({ path: z.string() }) } } } },
      responses: { 200: json(z.object({ path: z.string() }), 'Created'), ...ERRORS },
    }),
    async (c) => {
      const s = await sessionFor(c, true);
      if (isRefusal(s)) return refuse(c, s);
      try {
        return c.json({ path: await makeWorkspaceFolder(s.sessionId, s.metadata, c.req.valid('json').path) }, 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // POST …/workspace-volume/files/move
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: `${base}/files/move`,
      ...meta('sessions.workspace_volume.files.move', 'Rename or move a file or folder in the Workspace Volume', `Never over an existing path (409). ${MOUNTED}`, PROJECT_ACTIONS.PROJECT_SESSION_START),
      request: { params: Params, body: { content: { 'application/json': { schema: z.object({ from: z.string(), to: z.string() }) } } } },
      responses: { 200: json(z.object({ from: z.string(), to: z.string() }), 'Moved'), ...ERRORS },
    }),
    async (c) => {
      const s = await sessionFor(c, true);
      if (isRefusal(s)) return refuse(c, s);
      const { from, to } = c.req.valid('json');
      try {
        return c.json(await moveWorkspaceFile(s.sessionId, s.metadata, from, to), 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );

  // DELETE …/workspace-volume/files?path=&recursive=
  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: `${base}/files`,
      ...meta('sessions.workspace_volume.files.delete', 'Delete a file or folder of the Workspace Volume', `\`recursive=true\` deletes a folder with its contents. ${MOUNTED}`, PROJECT_ACTIONS.PROJECT_SESSION_START),
      request: { params: Params, query: z.object({ path: z.string(), recursive: z.string().optional() }) },
      responses: { 200: json(z.object({ path: z.string() }), 'Deleted'), ...ERRORS },
    }),
    async (c) => {
      const s = await sessionFor(c, true);
      if (isRefusal(s)) return refuse(c, s);
      try {
        return c.json({ path: await removeWorkspaceFile(s.sessionId, s.metadata, c.req.query('path'), c.req.query('recursive') === 'true') }, 200);
      } catch (err) {
        return refuse(c, refusalOf(err));
      }
    },
  );
}
