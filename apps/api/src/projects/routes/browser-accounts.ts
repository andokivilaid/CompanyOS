/**
 * The Browser connector, the routes a PERSON uses (connectors/kortix-agent/browser/).
 * Agents never call these: they use the `kortix_browser` connector's tools
 * through the gateway, which never hands out a live link.
 *
 *   GET    /v1/projects/:id/browser-accounts                          the Browser accounts you can see
 *   POST   /v1/projects/:id/browser-accounts                          add one; answers the sign-in live view
 *   GET    /v1/projects/:id/browser-accounts/:connectionId            one account
 *   PATCH  /v1/projects/:id/browser-accounts/:connectionId            its browser settings (apply at the next open)
 *   POST   /v1/projects/:id/browser-accounts/:connectionId/connect    reconnect; answers the live view
 *   POST   /v1/projects/:id/browser-accounts/:connectionId/connect/complete   Done: save the sign-in
 *   POST   /v1/projects/:id/browser-accounts/:connectionId/connect/cancel     close the sign-in window
 *   DELETE /v1/projects/:id/browser-accounts/:connectionId            disconnect: the account and its profile
 *
 * Every route needs the `platinum_browser` flag (403 `feature_disabled`), a
 * person's own credential (a session or agent token gets 403
 * `browser_account_people_only`: a live link drives the signed-in browser), and
 * writes refuse a platform operator acting as the customer (the act-as deny-list
 * in shared/impersonation.ts, and `personAccess` again here), and
 * the account: your own, or a workspace account you manage. Reading needs only
 * to be able to use the account.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { accountDataBoundary } from '../../accounts/data-boundary-core';
import {
  BrowserAccountError,
  type BrowserAccountOwner,
  browserAccountOwners,
  cancelConnect,
  completeConnect,
  createBrowserAccount,
  deleteBrowserAccount,
  getBrowserAccountView,
  listBrowserAccounts,
  startConnect,
  updateBrowserAccountSettings,
} from '../../connectors/kortix-agent/browser/accounts';
import { listRegions } from '../../connectors/kortix-agent/browser/platinum';
import {
  BROWSER_DISPLAYS,
  BROWSER_OSES,
  BROWSER_PROXY_MODES,
  DEFAULT_BROWSER_SETTINGS,
  IDLE_MINUTES_MAX,
  MAX_MINUTES_MAX,
  MAX_MINUTES_MIN,
} from '../../connectors/kortix-agent/browser/settings';
import { BROWSER_COUNTRIES } from '../../connectors/kortix-agent/browser/site';
import { requireFeatureFlag } from '../../feature-flags/http-gate';
import { PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { getImpersonationContext } from '../../shared/impersonation';
import { workspaceIdParam } from '../../shared/route-params';
import { isUuid } from '../../shared/validate';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { type ConnectionReachabilityActor, connectionIsReachable } from '../lib/connection-access';
import { audiencePersonId, loadConnectionAudience } from '../lib/connection-audience';
import { requestAgentPrincipalReach } from '../lib/personal-resources';

const BrowserSettingsSchema = z
  .object({
    country: z.string().openapi({ description: 'ISO country: the browser’s place (languages, timezone) and the managed exit’s country.' }),
    proxy: z.enum(BROWSER_PROXY_MODES as unknown as ['auto', 'managed', 'none', 'custom']).openapi({
      description: '`managed` (default): a residential address in `country` that stays the same across opens. `none`: the browser’s own datacenter address. `custom`: your proxy. (`auto` is a session-browser default only: an account keeps one address.)',
    }),
    custom_proxy: z
      .object({ server: z.string() })
      .nullable()
      .openapi({ description: 'The custom proxy\u2019s server (`scheme://host:port`). Never its credentials: those are sealed on the account and only its own browser reads them.' }),
    display: z.enum(BROWSER_DISPLAYS as unknown as ['headful', 'headless']),
    os: z.enum(BROWSER_OSES as unknown as ['auto', 'windows', 'mac', 'linux']).openapi({ description: 'The OS the browser presents. `auto`: the platform’s default.' }),
    locale: z.string().nullable().openapi({ description: 'BCP 47, e.g. de-DE. Null follows the country.' }),
    timezone: z.string().nullable().openapi({ description: 'IANA, e.g. Europe/Berlin. Null follows the country.' }),
    region: z.string().nullable().openapi({ description: 'Where the browser runs. Null: the platform’s choice.' }),
    idle_minutes: z.number().openapi({ description: `An agent’s browser pauses after this many idle minutes (0: never, at most ${IDLE_MINUTES_MAX}).` }),
    max_minutes: z.number().openapi({ description: `The longest an agent keeps one browser open (${MAX_MINUTES_MIN}–${MAX_MINUTES_MAX}).` }),
  })
  .openapi('BrowserAccountSettings');

const SettingsInputSchema = z
  .object({
    country: z.string().optional(),
    proxy: z.enum(['auto', 'managed', 'none', 'custom']).optional(),
    custom_proxy: z
      .object({ server: z.string(), username: z.string().optional(), password: z.string().optional() })
      .nullable()
      .optional()
      .openapi({ description: 'With `proxy: custom`: the server (`http://`, `https://` or `socks5://` with host and port) and its sign-in. Sealed on the account: not a project secret, and only changed through this route. Omit to keep the stored one.' }),
    display: z.enum(['headful', 'headless']).optional(),
    os: z.enum(['auto', 'windows', 'mac', 'linux']).optional(),
    locale: z.string().nullable().optional(),
    timezone: z.string().nullable().optional(),
    region: z.string().nullable().optional(),
    idle_minutes: z.number().optional(),
    max_minutes: z.number().optional(),
  })
  .openapi('BrowserAccountSettingsInput', { description: 'Fields to set. Unnamed fields keep their value (their default for a new account). Checked server-side.' });

const BrowserAccountSchema = z
  .object({
    connection_id: z.string(),
    label: z.string(),
    owner_type: z.string(),
    owner_id: z.string().nullable(),
    site: z.object({ origin: z.string(), host: z.string(), start_url: z.string() }),
    country: z.string(),
    settings: BrowserSettingsSchema,
    state: z.enum(['connecting', 'connected', 'signed_out']),
    state_reason: z.string().nullable(),
    in_use: z.object({ by: z.enum(['connect', 'agent']), until: z.string(), holder_is_you: z.boolean() }).nullable(),
    usage: z.object({
      seconds: z.number().openapi({ description: 'Seconds browsers ran on this account (billed as sandbox compute).' }),
      proxy_bytes: z.number().openapi({ description: 'Residential proxy bytes Platinum reported at each close (billed per GiB).' }),
    }),
    last_saved_at: z.string().nullable(),
    last_used_at: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi('BrowserAccount');

const LiveViewSchema = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('ready'), live_url: z.string(), expires_at: z.string() }),
    z.object({ status: z.literal('starting'), retry_after_ms: z.number(), preparing_region: z.literal(true).optional() }),
    z.object({ status: z.literal('not_needed') }),
  ])
  .openapi('BrowserAccountSignIn', {
    description:
      '`ready`: the sign-in live view for this person only (treat `live_url` as a secret). `starting`: Platinum is still starting the browser; call `connect` again after `retry_after_ms` to get the same browser. `not_needed`: a blank profile with no site, connected already.',
  });

const accountParams = z.object({ workspaceId: z.string(), connectionId: z.string() });

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The project, for a person, with the flag on. Answers the refusal response instead when not. */
async function personAccess(c: Context, projectId: string): Promise<{ loaded: Loaded } | { refusal: Response }> {
  const loaded = await loadProjectForUser(c as never, projectId, 'read');
  if (!loaded) return { refusal: c.json({ error: 'Not found' }, 404) };
  const flag = requireFeatureFlag(c, loaded.row.metadata, 'platinum_browser');
  if (flag) return { refusal: flag };
  if (isProjectSessionPrincipal(c) || c.get('authType') === 'service_account') {
    return {
      refusal: c.json(
        {
          error: 'Only a person can sign a Browser account in. Agents use the kortix_browser connector.',
          code: 'browser_account_people_only',
        },
        403,
      ),
    };
  }
  // A write while a platform operator acts as this customer: refused (the act-as deny-list says so first; this is the second lock).
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && getImpersonationContext()) {
    return {
      refusal: c.json({ error: 'Browser accounts cannot be changed while acting as a customer.', code: 'browser_account_people_only' }, 403),
    };
  }
  return { loaded };
}

type Intent = 'manage' | 'use';

/** Who may do what with which Browser account, for one person. */
async function ownerFilter(c: Context, loaded: Loaded): Promise<(owner: BrowserAccountOwner, intent: Intent) => boolean> {
  const manages = await projectCapabilityAllowed(
    c as never,
    loaded.userId,
    loaded.row.accountId,
    loaded.row.projectId,
    PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
  );
  const actor: ConnectionReachabilityActor = {
    userId: loaded.userId,
    isServiceAccount: false,
    agentPrincipal: await requestAgentPrincipalReach(c as never, loaded.actor),
  };
  const audienceOf = await loadConnectionAudience({
    projectId: loaded.row.projectId,
    accountId: loaded.row.accountId,
    userId: audiencePersonId({ actingUserId: actor.userId, actingPrincipalIsServiceAccount: false, agentPrincipal: actor.agentPrincipal }),
  });
  return (owner, intent) => {
    // Your own account is yours alone; nobody else signs it in.
    if (owner.ownerType === 'member') return owner.ownerId === loaded.userId;
    if (owner.ownerType !== 'project') return false;
    if (manages) return true;
    // A workspace account: its managers sign it in and remove it; whoever it is
    // shared with may read it.
    return (
      intent === 'use' &&
      connectionIsReachable({
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        actingUserId: actor.userId,
        actingPrincipalIsServiceAccount: false,
        agentPrincipal: actor.agentPrincipal,
        audience: audienceOf(owner.connectionId),
      })
    );
  };
}

/** May this person manage (sign in, remove) or use (read) the account? Also the session browser's rule for an account's browser (./session-browser.ts). */
export async function browserAccountAllowed(c: Context, loaded: Loaded, connectionId: string, intent: Intent): Promise<boolean> {
  if (!isUuid(connectionId)) return false;
  const owner = (await browserAccountOwners(loaded.row.projectId)).find((o) => o.connectionId === connectionId);
  if (!owner) return false;
  return (await ownerFilter(c, loaded))(owner, intent);
}

/** Every Browser account this person may use or manage. */
async function visibleConnectionIds(c: Context, loaded: Loaded): Promise<string[]> {
  const owners = await browserAccountOwners(loaded.row.projectId);
  if (owners.length === 0) return [];
  const allowed = await ownerFilter(c, loaded);
  return owners.filter((o) => allowed(o, 'use')).map((o) => o.connectionId);
}

function refusal(c: Context, error: unknown): Response {
  if (error instanceof BrowserAccountError) {
    return c.json({ error: error.message, code: error.code, ...error.details }, error.status as 400);
  }
  throw error;
}

const notFound = (c: Context) => c.json({ error: 'No such Browser account in this workspace.', code: 'browser_account_not_found' }, 404);

export function registerBrowserAccountsRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/browser-accounts',
      operationId: 'browser_accounts.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'List Browser accounts',
      description:
        'The Browser connector accounts this person can use or manage: sign-in page, network country, whether it is signed in, whether a browser is open on it, and its usage. Never a link or a cookie.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
        200: json(
          z.object({
            accounts: z.array(BrowserAccountSchema),
            countries: z.array(z.string()),
            regions: z.array(z.object({ region: z.string(), label: z.string() })).openapi({
              description: 'The regions a browser can run in. Offer a choice only when there are two or more.',
            }),
            default_settings: BrowserSettingsSchema,
          }),
          'Browser accounts',
        ),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      const ids = await visibleConnectionIds(c, access.loaded);
      const [accounts, regions] = await Promise.all([listBrowserAccounts(projectId, ids, access.loaded.userId), listRegions()]);
      return c.json({ accounts, countries: [...BROWSER_COUNTRIES], regions: regions ?? [], default_settings: { ...DEFAULT_BROWSER_SETTINGS } }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/browser-accounts',
      operationId: 'browser_accounts.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Add a Browser account',
      description:
        'Add a Browser connector account (one Agent browser profile) and open its sign-in browser. Answers the account and its sign-in: a `control` live view (`live_url`) for this person only, or `starting` (call `connect` again). The person signs in there, then calls `connect/complete`. `owner: "me"` makes it private to them; `"workspace"` needs the connections-manage permission. `country` is the residential network exit and the browser\'s place (default US); in an account with the EU data boundary it must be an EU country. `settings` sets the browser (network, display, OS, locale, timezone, region, timeouts); every open applies them.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                site_url: z.string().optional().openapi({ description: 'The sign-in page, e.g. https://www.example.com/login. Omit for a blank profile: signed in to nothing, connected at once (`connect.status: not_needed`).' }),
                label: z.string().optional().openapi({ description: 'The account name agents pick it by, e.g. "LinkedIn (alice@acme)". Default: the site host.' }),
                owner: z.enum(['me', 'workspace']).optional(),
                country: z.string().optional(),
                settings: SettingsInputSchema.optional(),
              }),
            },
          },
        },
      },
      responses: {
        201: json(z.object({ account: BrowserAccountSchema, connect: LiveViewSchema }), 'The account and its sign-in live view'),
        ...errors(400, 402, 403, 404, 409, 429, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      const { loaded } = access;
      const body = await readJsonObject(c);
      const owner = body.owner === 'workspace' ? 'workspace' : 'me';
      if (owner === 'workspace') {
        const manages = await projectCapabilityAllowed(c as never, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE);
        if (!manages) return c.json({ error: 'Only a person who manages the workspace’s accounts can add one for everyone. Add it as yours.', code: 'browser_account_forbidden' }, 403);
      }
      try {
        const created = await createBrowserAccount({
          projectId,
          accountId: loaded.row.accountId,
          userId: loaded.userId,
          owner,
          label: typeof body.label === 'string' ? body.label : undefined,
          siteUrl: body.site_url,
          country: body.country,
          settings: body.settings,
          euBoundary: (await accountDataBoundary(loaded.row.accountId)) === 'eu',
        });
        return c.json(created, 201);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/browser-accounts/{connectionId}',
      operationId: 'browser_accounts.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Get a Browser account',
      ...auth,
      request: { params: accountParams },
      responses: { 200: json(BrowserAccountSchema, 'The Browser account'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'use'))) return notFound(c) as never;
      try {
        return c.json(await getBrowserAccountView(projectId, connectionId, access.loaded.userId), 200);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/browser-accounts/{connectionId}',
      operationId: 'browser_accounts.update',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Change a Browser account’s settings',
      description:
        'Set the account\'s browser settings. They apply when its next browser opens (agent use, sign-in, reconnect); an open browser keeps its own. `identity_changed` names a changed country, OS or proxy on an account with a saved sign-in: the site then sees another address or machine and may ask to sign in again. `400 browser_account_settings_invalid` names the `field`.',
      ...auth,
      request: {
        params: accountParams,
        body: { content: { 'application/json': { schema: lenientBody({ settings: SettingsInputSchema }) } } },
      },
      responses: {
        200: json(
          z.object({
            account: BrowserAccountSchema,
            identity_changed: z.array(z.enum(['country', 'os', 'proxy'])),
            applies: z.literal('next_open'),
          }),
          'The account with its new settings',
        ),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'manage'))) return notFound(c) as never;
      const body = await readJsonObject(c);
      try {
        return c.json(
          await updateBrowserAccountSettings({
            projectId,
            connectionId,
            userId: access.loaded.userId,
            settings: body.settings,
            euBoundary: (await accountDataBoundary(access.loaded.row.accountId)) === 'eu',
          }),
          200,
        );
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/browser-accounts/{connectionId}/connect',
      operationId: 'browser_accounts.connect',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Reconnect a Browser account',
      description:
        'Open the account\'s sign-in browser (the same profile, machine and network the agents use) and answer a `control` live view for this person, or `starting` while Platinum starts it. Calling it again answers the same browser (a fresh link once it runs). `409 browser_account_busy` while an agent has it open.',
      ...auth,
      request: { params: accountParams },
      responses: { 200: json(LiveViewSchema, 'The sign-in live view'), ...errors(402, 403, 404, 409, 429, 502, 503) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'manage'))) return notFound(c) as never;
      try {
        return c.json(await startConnect({ projectId, connectionId, userId: access.loaded.userId }), 200);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/browser-accounts/{connectionId}/connect/complete',
      operationId: 'browser_accounts.connect.complete',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Save a Browser account sign-in',
      description:
        'The person signed in: save the browser into the account\'s profile (cookies and site storage, sealed in Platinum), close it, and mark the account connected. `422 browser_account_not_signed_in` when the browser holds no cookie yet.',
      ...auth,
      request: { params: accountParams },
      responses: {
        200: json(z.object({ account: BrowserAccountSchema, saved: z.object({ cookie_count: z.number(), origins: z.array(z.string()) }) }), 'Saved'),
        ...errors(403, 404, 409, 422, 502),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'manage'))) return notFound(c) as never;
      try {
        return c.json(await completeConnect({ projectId, connectionId, userId: access.loaded.userId }), 200);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/browser-accounts/{connectionId}/connect/cancel',
      operationId: 'browser_accounts.connect.cancel',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Close a Browser account sign-in',
      description: 'Close the sign-in browser without saving. An account whose first sign-in never finished is removed (`account: null`).',
      ...auth,
      request: { params: accountParams },
      responses: { 200: json(z.object({ account: BrowserAccountSchema.nullable() }), 'Closed'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'manage'))) return notFound(c) as never;
      try {
        return c.json(await cancelConnect({ projectId, connectionId, userId: access.loaded.userId }), 200);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/browser-accounts/{connectionId}',
      operationId: 'browser_accounts.delete',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['connectors'],
      summary: 'Disconnect a Browser account',
      description: 'Close its browser, delete its sealed profile in Platinum, and remove the account. Agents can no longer use it.',
      ...auth,
      request: { params: accountParams },
      responses: { 200: json(z.object({ deleted: z.literal(true) }), 'Removed'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const access = await personAccess(c, projectId);
      if ('refusal' in access) return access.refusal as never;
      if (!(await browserAccountAllowed(c, access.loaded, connectionId, 'manage'))) return notFound(c) as never;
      try {
        await deleteBrowserAccount({ projectId, connectionId });
        return c.json({ deleted: true as const }, 200);
      } catch (error) {
        return refusal(c, error) as never;
      }
    },
  );
}
