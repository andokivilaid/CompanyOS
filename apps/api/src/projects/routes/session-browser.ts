/**
 * The session browser (connectors/kortix-agent/browser/session.ts), flag `platinum_browser`.
 *
 * The session's box (session token only; the `kortix` agent-browser plugin calls these):
 *   POST /v1/projects/:id/session-browser/launch     the session's cloud browser: a fresh CDP URL, or {kind:"local"}
 *   POST /v1/projects/:id/session-browser/close      `agent-browser close`: delete the session's browser
 *   GET  /v1/projects/:id/session-browser            `kortix browser status`
 *
 * A person who can see the session (the Cloud browser panel):
 *   GET  /v1/projects/:id/sessions/:sid/browser             what the browser is now
 *   POST /v1/projects/:id/sessions/:sid/browser/live-url    a live link: `view` to watch; `control`/`drive` to act
 *   POST /v1/projects/:id/sessions/:sid/browser/takeover    take control: the agent's input waits
 *   POST /v1/projects/:id/sessions/:sid/browser/release     give control back (Done): an agent waiting on it resumes
 *
 * Workspace settings:
 *   GET|PUT /v1/projects/:id/browser-defaults   the settings a session's own browser is created with
 *
 * Only `launch` works with the flag off: it answers `{kind:"local"}`, so a box
 * that booted with the flag on falls back to its own Chromium. Every other route
 * answers 403 `feature_disabled`. A CDP URL goes only to the session's own box;
 * a live link only to a person; neither is stored or logged.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { accountDataBoundary } from '../../accounts/data-boundary-core';
import * as platinum from '../../connectors/kortix-agent/browser/platinum';
import {
  type AccountGate,
  SessionBrowserError,
  closeSessionBrowser,
  launchSessionBrowser,
  readWorkspaceBrowserDefaults,
  releaseSessionBrowser,
  saveWorkspaceBrowserDefaults,
  sessionBrowserLiveLink,
  sessionBrowserView,
  takeOverSessionBrowser,
} from '../../connectors/kortix-agent/browser/session';
import { parseBrowserSettings } from '../../connectors/kortix-agent/browser/settings';
import { BROWSER_COUNTRIES } from '../../connectors/kortix-agent/browser/site';
import { requireFeatureFlag } from '../../feature-flags/http-gate';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { getImpersonationContext } from '../../shared/impersonation';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { guardSession, sessionAccessDenied } from '../lib/http-session-access';
import { requestAgentPrincipalReach } from '../lib/http-personal-resources';
import { resolveSessionConnectorConnectionOutcome } from '../lib/session-connector-bindings';
import { browserAccountAllowed } from './browser-accounts';

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The Kortix session a request acts for: only a session-bound token names one. */
function kortixSessionOf(c: Context): string | null {
  if (!isProjectSessionPrincipal(c as never)) return null;
  return ((c as Context).get('sessionId') as string | undefined) ?? null;
}

function refusal(c: Context, error: SessionBrowserError) {
  return c.json({ error: error.message, code: error.code, ...error.details }, error.status as 400);
}

const CaptchaSchema = z
  .object({
    mode: z.enum(['auto', 'off']).openapi({ description: '`auto`: the browser solves CAPTCHAs itself. `off`: it does not; the agent asks the person.' }),
    solved: z.number().openapi({ description: 'What this browser solved.' }),
    last: z.object({ type: z.string(), status: z.string(), code: z.string().nullable(), host: z.string().nullable(), at: z.string().nullable() }).nullable(),
  })
  .openapi('SessionBrowserCaptcha');

const ActivitySchema = z
  .object({
    kind: z.enum(['waiting', 'control', 'captcha_solving', 'captcha_solved', 'captcha_failed', 'page']).openapi({
      description:
        '`waiting`: the agent asked for the person. `control`: a person holds the browser. `captcha_*`: a challenge in the last 60 s. `page`: the page it shows.',
    }),
    text: z.string().openapi({ description: 'The line in English, e.g. "On example.com".' }),
    detail: z.string().nullable().openapi({ description: 'The agent’s reason (`waiting`) or the page’s host (`page`); null otherwise.' }),
    at: z.string().openapi({ description: 'When it began (ISO).' }),
  })
  .openapi('SessionBrowserActivity');

const SessionBrowserViewSchema = z
  .object({
    kind: z.enum(['session', 'account']).openapi({ description: '`account`: the session is using a Browser account, and this is its browser.' }),
    state: z.string().openapi({ description: '`starting` while the browser is created; then Platinum’s status (`running`, `paused`, `deleted`, …).' }),
    account: z.string().nullable(),
    headful: z.boolean(),
    country: z.string().nullable(),
    proxy: z.string().openapi({ description: '`auto` (the network picked per site), `managed` (residential), `custom` or `none`.' }),
    takeover: z.object({ active: z.boolean(), instructions: z.string().nullable(), expires_at: z.string().nullable() }).nullable(),
    starting: z
      .object({ since: z.string(), typical_seconds: z.number().int() })
      .nullable()
      .openapi({ description: 'While `state` is `starting`: when the start began (ISO) and how many seconds one typically takes. Null otherwise.' }),
    request: z
      .object({ id: z.string(), reason: z.string(), requested_at: z.string(), expires_at: z.string() })
      .nullable()
      .openapi({ description: 'The agent asked for the person (`request_human`) and waits for Done: what for, and until when.' }),
    captcha: CaptchaSchema.nullable().openapi({ description: 'CAPTCHA solving in this browser and its latest challenge, read from Platinum. Null until the browser runs.' }),
    activity: ActivitySchema.nullable().openapi({ description: 'What the browser does now, in one line. The page is read for a person only. Null when nothing is known.' }),
  })
  .openapi('SessionBrowser');

const StatusSchema = z.object({ enabled: z.boolean(), browser: SessionBrowserViewSchema.nullable() }).openapi('SessionBrowserStatus');

const LaunchSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('cloud'),
      cdp_url: z.string().openapi({ description: 'A credential: the browser’s CDP URL for this session’s agent-browser only.' }),
      run_id: z.string(),
      browser: z.enum(['session', 'account']),
      account: z.string().nullable(),
      headful: z.boolean(),
    }),
    z.object({ kind: z.literal('local'), reason: z.string(), message: z.string() }),
  ])
  .openapi('SessionBrowserLaunch');

const LiveLinkSchema = z.object({ url: z.string(), expires_at: z.string() }).openapi('SessionBrowserLiveLink');

const BrowserSettingsSchema = z
  .object({
    country: z.string(),
    proxy: z.enum(['auto', 'managed', 'none', 'custom']),
    custom_proxy: z.object({ server: z.string() }).nullable(),
    display: z.enum(['headful', 'headless']),
    os: z.enum(['auto', 'windows', 'mac', 'linux']),
    locale: z.string().nullable(),
    timezone: z.string().nullable(),
    region: z.string().nullable(),
    idle_minutes: z.number(),
    max_minutes: z.number(),
  })
  .openapi('BrowserSettings');

const BrowserDefaultsSchema = z
  .object({
    settings: BrowserSettingsSchema,
    countries: z.array(z.string()),
    regions: z.array(z.object({ region: z.string(), label: z.string() })).openapi({ description: 'Offered only when the deployment has 2 or more regions.' }),
  })
  .openapi('BrowserDefaults');

const workspaceParams = z.object({ workspaceId: z.string() });
const sessionParams = z.object({ workspaceId: z.string(), sessionId: z.string() });

/** The project for the session's own box. */
async function sessionBox(c: Context): Promise<{ loaded: Loaded; sessionId: string } | { refusal: Response }> {
  const projectId = workspaceIdParam(c as never);
  const loaded = await loadProjectForUser(c as never, projectId, 'read');
  if (!loaded) return { refusal: c.json({ error: 'Not found' }, 404) };
  const sessionId = kortixSessionOf(c);
  if (!sessionId) {
    return {
      refusal: c.json({ error: 'Only an agent session launches its browser. People watch it in the session’s Agent browser panel.', code: 'session_browser_session_only' }, 403),
    };
  }
  return { loaded, sessionId };
}

/** The handoff a take-over or release names, or null. */
async function handoffIdOf(c: Context): Promise<string | null> {
  const { handoff_id } = await readJsonObject(c);
  return typeof handoff_id === 'string' && handoff_id ? handoff_id.slice(0, 128) : null;
}

/** The project and the session, for a person, with the flag on. */
async function personSession(
  c: Context,
  need: 'read' | 'lifecycle',
): Promise<{ loaded: Loaded; sessionId: string; mayUseAccount: AccountGate } | { refusal: Response }> {
  const projectId = workspaceIdParam(c as never);
  const loaded = await loadProjectForUser(c as never, projectId, 'read');
  if (!loaded) return { refusal: c.json({ error: 'Not found' }, 404) };
  const flag = requireFeatureFlag(c, loaded.row.metadata, 'platinum_browser');
  if (flag) return { refusal: flag };
  if (callerKortixSessionId(c as never) !== null || isProjectSessionPrincipal(c as never) || c.get('authType') === 'service_account') {
    return { refusal: c.json({ error: 'Only a person watches or takes over a session’s browser.', code: 'session_browser_people_only' }, 403) };
  }
  // A platform operator acting as this customer reads the panel, never drives the browser (the act-as deny-list says so first).
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && getImpersonationContext()) {
    return { refusal: c.json({ error: 'A session’s browser cannot be driven while acting as a customer.', code: 'session_browser_people_only' }, 403) };
  }
  const sessionId = c.req.param('sessionId') ?? '';
  const guard = await guardSession(c, loaded, sessionId, need);
  if (!guard.ok) return { refusal: sessionAccessDenied(c, guard) };
  // Reading the session is not enough for a browser that is a Browser account's: the account's own rule decides.
  return { loaded, sessionId, mayUseAccount: (connectionId) => browserAccountAllowed(c, loaded, connectionId, 'use') };
}

export function registerSessionBrowserRoutes(): void {
  // ─── the session's box ────────────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/session-browser/launch',
      operationId: 'sessions.browser.box.launch',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'internal',
      tags: ['sessions'],
      summary: 'Launch the session’s Agent browser',
      description:
        'The calling session’s Agent browser for agent-browser: created on the first launch, else the same browser with a fresh CDP URL. A session holding a Browser account gets that account’s browser. `kind: "local"` means the Agent browser cannot be used now (flag off, no Platinum, no capacity) and the caller uses its own Chromium. Session tokens only. 402 when the account cannot pay for compute, like a sandbox start. 409 `session_browser_starting`: run it again.',
      ...auth,
      request: {
        params: workspaceParams,
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                agent_browser_session: z.string().optional().openapi({ description: 'The agent-browser session name (informational).' }),
                headed: z.boolean().optional(),
              }),
            },
          },
        },
      },
      responses: { 200: json(LaunchSchema, 'The browser to connect to'), ...errors(402, 403, 404, 409, 429, 502) },
    }),
    async (c) => {
      const box = await sessionBox(c as never);
      if ('refusal' in box) return box.refusal as never;
      c.header('Cache-Control', 'no-store');
      try {
        // Read only when the session holds a Browser account: the common launch (the session's own browser) skips it.
        let principal: ReturnType<typeof requestAgentPrincipalReach> | null = null;
        const answer = await launchSessionBrowser({
          projectId: box.loaded.row.projectId,
          accountId: box.loaded.row.accountId,
          sessionId: box.sessionId,
          userId: box.loaded.userId ?? null,
          projectMetadata: box.loaded.row.metadata,
          // The connector call rule, asked again now: a lease outlives a revoked grant or a narrowed audience.
          mayUseAccount: async (connectionId) => {
            principal ??= requestAgentPrincipalReach(c as never, box.loaded.actor ?? null);
            const agentPrincipal = await principal;
            const outcome = await resolveSessionConnectorConnectionOutcome({
              accountId: box.loaded.row.accountId,
              projectId: box.loaded.row.projectId,
              sessionId: box.sessionId,
              alias: 'kortix-browser',
              actingUserId: box.loaded.userId,
              account: connectionId,
              agentPrincipal: agentPrincipal ? { onBehalfOfUserId: agentPrincipal.onBehalfOfUserId, agentId: agentPrincipal.agentId ?? null } : null,
            });
            // The agent's access rows are read where the session's browser is found (session-context.ts `currentBrowser`).
            return outcome.kind === 'ok' && outcome.connection.connectionId === connectionId;
          },
        });
        return c.json(answer, 200);
      } catch (error) {
        if (error instanceof SessionBrowserError) return refusal(c as never, error) as never;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/session-browser/close',
      operationId: 'sessions.browser.box.close',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'internal',
      tags: ['sessions'],
      summary: 'Close the session’s Agent browser',
      description: '`agent-browser close` in the session: its own browser is deleted; a Browser account’s browser is saved and closed. Session tokens only.',
      ...auth,
      request: {
        params: workspaceParams,
        body: { content: { 'application/json': { schema: lenientBody({ run_id: z.string() }) } } },
      },
      responses: { 200: json(z.object({ closed: z.boolean() }), 'Closed'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const box = await sessionBox(c as never);
      if ('refusal' in box) return box.refusal as never;
      const body = await readJsonObject(c);
      const runId = typeof body.run_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.run_id) ? body.run_id : null;
      if (!runId) return c.json({ error: 'run_id is required', code: 'session_browser_run_invalid' }, 400);
      try {
        return c.json(
          await closeSessionBrowser({ projectId: box.loaded.row.projectId, sessionId: box.sessionId, userId: box.loaded.userId ?? null, runId }),
          200,
        );
      } catch (error) {
        if (error instanceof SessionBrowserError) return refusal(c as never, error) as never;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/session-browser',
      operationId: 'sessions.browser.box.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'internal',
      tags: ['sessions'],
      summary: 'The calling session’s Agent browser',
      ...auth,
      request: { params: workspaceParams },
      responses: { 200: json(StatusSchema, 'Status'), ...errors(403, 404) },
    }),
    async (c) => {
      const box = await sessionBox(c as never);
      if ('refusal' in box) return box.refusal as never;
      const enabled = resolveFeatureFlag(box.loaded.row.metadata, 'platinum_browser');
      const browser = enabled
        ? await sessionBrowserView({ projectId: box.loaded.row.projectId, sessionId: box.sessionId, projectMetadata: box.loaded.row.metadata })
        : null;
      return c.json({ enabled, browser }, 200);
    },
  );

  // ─── a person ────────────────────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/browser',
      operationId: 'sessions.browser.get',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'The session’s Agent browser',
      description: 'What the session’s Agent browser is now. `browser` is null until the agent first opens a page.',
      ...auth,
      request: { params: sessionParams },
      responses: { 200: json(StatusSchema, 'Status'), ...errors(403, 404) },
    }),
    async (c) => {
      const person = await personSession(c as never, 'read');
      if ('refusal' in person) return person.refusal as never;
      const browser = await sessionBrowserView({
        projectId: person.loaded.row.projectId,
        sessionId: person.sessionId,
        projectMetadata: person.loaded.row.metadata,
        mayUseAccount: person.mayUseAccount,
      });
      return c.json({ enabled: true, browser }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/browser/live-url',
      operationId: 'sessions.browser.live_url.create',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'A live view of the session’s Agent browser',
      description:
        'A live link for this viewer, to embed in an iframe. `view` (default) watches; `control` and `drive` act on the page and need the session owner or a workspace manager. Treat the URL as a secret: whoever holds it holds the link. 15 minutes.',
      ...auth,
      request: {
        params: sessionParams,
        body: { content: { 'application/json': { schema: lenientBody({ mode: z.enum(['view', 'control', 'drive']).optional() }) } } },
      },
      responses: { 200: json(LiveLinkSchema, 'The live link'), ...errors(400, 403, 404, 409, 502) },
    }),
    async (c) => {
      const body = await readJsonObject(c);
      const mode = body.mode === undefined ? 'view' : body.mode;
      if (!platinum.LIVE_MODES.includes(mode as platinum.LiveMode)) {
        return c.json({ error: 'mode is view, control or drive', code: 'session_browser_mode_invalid' }, 400);
      }
      const person = await personSession(c as never, mode === 'view' ? 'read' : 'lifecycle');
      if ('refusal' in person) return person.refusal as never;
      c.header('Cache-Control', 'no-store');
      try {
        const link = await sessionBrowserLiveLink({
          projectId: person.loaded.row.projectId,
          sessionId: person.sessionId,
          mode: mode as platinum.LiveMode,
          mayUseAccount: person.mayUseAccount,
        });
        return c.json({ url: link.url, expires_at: link.expires_at }, 200);
      } catch (error) {
        if (error instanceof SessionBrowserError) return refusal(c as never, error) as never;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/browser/takeover',
      operationId: 'sessions.browser.takeover',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'Take control of the session’s Agent browser',
      description:
        'The agent’s input, navigation and tab changes are held (it can still read the page) and you get a `drive` live link: tabs, an address bar, mouse and keyboard. Ends with release, or after 30 minutes. Session owner or workspace manager.',
      ...auth,
      request: {
        params: sessionParams,
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                handoff_id: z.string().optional().openapi({ description: 'Take control only within this request of the agent (`request.id` of the status); 409 `session_browser_request_ended` once it no longer waits.' }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(z.object({ live_url: z.string(), expires_at: z.string(), handoff_id: z.string().nullable() }), 'You have control'),
        ...errors(403, 404, 409, 502),
      },
    }),
    async (c) => {
      const person = await personSession(c as never, 'lifecycle');
      if ('refusal' in person) return person.refusal as never;
      const handoffId = await handoffIdOf(c);
      c.header('Cache-Control', 'no-store');
      try {
        return c.json(
          await takeOverSessionBrowser({ projectId: person.loaded.row.projectId, sessionId: person.sessionId, mayUseAccount: person.mayUseAccount, handoffId }),
          200,
        );
      } catch (error) {
        if (error instanceof SessionBrowserError) return refusal(c as never, error) as never;
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/browser/release',
      operationId: 'sessions.browser.release',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'Give control of the session’s Agent browser back to the agent',
      description: 'Done: the handoff ends and the agent’s input flows again. When the agent asked for the person (`request_human`), it is told at once and resumes on the same tab.',
      ...auth,
      request: {
        params: sessionParams,
        body: { content: { 'application/json': { schema: lenientBody({ handoff_id: z.string().optional() }) } } },
      },
      responses: { 200: json(z.object({ released: z.boolean() }), 'Released'), ...errors(403, 404, 409, 502) },
    }),
    async (c) => {
      const person = await personSession(c as never, 'lifecycle');
      if ('refusal' in person) return person.refusal as never;
      const handoffId = await handoffIdOf(c);
      try {
        return c.json(
          await releaseSessionBrowser({
            projectId: person.loaded.row.projectId,
            sessionId: person.sessionId,
            handoffId,
            mayUseAccount: person.mayUseAccount,
            userId: person.loaded.userId ?? null,
          }),
          200,
        );
      } catch (error) {
        if (error instanceof SessionBrowserError) return refusal(c as never, error) as never;
        throw error;
      }
    },
  );

  // ─── workspace defaults ─────────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/browser-defaults',
      operationId: 'browser_defaults.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'The workspace’s Agent browser defaults',
      description: 'The settings a session’s own Agent browser is created with. A session that uses a Browser account takes that account’s settings instead.',
      ...auth,
      request: { params: workspaceParams },
      responses: { 200: json(BrowserDefaultsSchema, 'Defaults'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const flag = requireFeatureFlag(c as never, loaded.row.metadata, 'platinum_browser');
      if (flag) return flag as never;
      const regions = (await platinum.listRegions()) ?? [];
      return c.json(
        { settings: readWorkspaceBrowserDefaults(loaded.row.metadata), countries: [...BROWSER_COUNTRIES], regions: regions.length >= 2 ? regions : [] },
        200,
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/browser-defaults',
      operationId: 'browser_defaults.set',
      'x-kortix-action': 'project.settings.write',
      // People only: the handler refuses every session token, so an agent's call held for approval could never run.
      'x-kortix-exposure': 'human',
      tags: ['projects'],
      summary: 'Set the workspace’s Agent browser defaults',
      description:
        'Change the fields you name; the others keep their value. Applies to session browsers started after the change. The network is `auto` (the default: the network picked per site), `managed` or `none`: a custom proxy (and its credentials) is set on a Browser account, never on the workspace. Needs project.settings.write.',
      ...auth,
      request: {
        params: workspaceParams,
        body: { content: { 'application/json': { schema: lenientBody({ settings: z.record(z.string(), z.unknown()) }) } } },
      },
      responses: { 200: json(BrowserDefaultsSchema, 'Defaults'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const flag = requireFeatureFlag(c as never, loaded.row.metadata, 'platinum_browser');
      if (flag) return flag as never;
      // A person's setting: a credential held in a sandbox never rewrites what every later session browser is created with.
      if (callerKortixSessionId(c as never) !== null || isProjectSessionPrincipal(c as never) || c.get('authType') === 'service_account') {
        return c.json({ error: 'Only a person changes the workspace’s browser defaults.', code: 'session_browser_people_only' }, 403) as never;
      }
      if (getImpersonationContext()) {
        return c.json({ error: 'Browser defaults cannot be changed while acting as a customer.', code: 'session_browser_people_only' }, 403) as never;
      }
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE);
      if (loaded.row.status === 'archived') return c.json({ error: 'Not found' }, 404);
      const body = await readJsonObject(c);
      const current = readWorkspaceBrowserDefaults(loaded.row.metadata);
      const regions = await platinum.listRegions();
      const parsed = parseBrowserSettings(body.settings, {
        current,
        regions: regions ? regions.map((r) => r.region) : null,
        euBoundary: (await accountDataBoundary(loaded.row.accountId).catch(() => null)) === 'eu',
        sessionDefaults: true,
      });
      if (!parsed.ok) return c.json({ error: parsed.error, code: 'browser_settings_invalid', field: parsed.field }, 400);
      if (parsed.settings.proxy === 'custom') {
        return c.json({ error: 'A custom proxy is set on a Browser account. Pick auto, managed or none for the workspace.', code: 'browser_settings_invalid', field: 'proxy' }, 400);
      }
      const saved = await saveWorkspaceBrowserDefaults(projectId, parsed.settings);
      if (!saved) return c.json({ error: 'Not found' }, 404);
      return c.json(
        { settings: saved, countries: [...BROWSER_COUNTRIES], regions: regions && regions.length >= 2 ? regions : [] },
        200,
      );
    },
  );
}
