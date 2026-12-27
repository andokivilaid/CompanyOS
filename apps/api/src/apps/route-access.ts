/**
 * The gate every App route runs: project membership, the App permission, then
 * the App's own visibility and the capability the route needs. Shared by
 * ./routes.ts and ./capability-routes.ts.
 */
import { requestAccessFields } from '../iam/request-access';
import { apps } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { PROJECT_ACTIONS, actorForUser, authorize } from '../iam';
import { agentMayOpenApp, agentMayUseEnv, getAgentGrant } from '../iam/agent-scope';
import { actingAgentOf } from '../iam/acting-writer';
import type { Actor } from '../iam/actor';
import { assertProjectCapability, loadProjectForUser } from '../projects/surface';
import type { AppEnv } from '../types';
import { db } from '../shared/db';
import { appVisibleToUser } from './access';
import { type AppCapability, type AppHostingType, appCapabilities, capabilityUnsupportedBody } from './capabilities';

/**
 * The App permission a route needs. Apps own these leaves outright — they no
 * longer borrow project.customize.write / project.gitops.read, so a custom role
 * can grant or revoke Apps without touching any other capability.
 *   read    list and open the Apps the caller may see, connect, mint a member token
 *   write   create, rename, resize, read and set the access policy
 *   deploy  ship a version, roll back, start, stop; read the operations view:
 *           deployments, their events and runtime logs, machines, volumes,
 *           snapshots
 *   admin   administer the App
 */
export type AppPermission = 'read' | 'write' | 'deploy' | 'admin';

const APP_PERMISSION_ACTION: Record<AppPermission, string> = {
  read: PROJECT_ACTIONS.PROJECT_APP_READ,
  write: PROJECT_ACTIONS.PROJECT_APP_WRITE,
  deploy: PROJECT_ACTIONS.PROJECT_APP_DEPLOY,
  admin: PROJECT_ACTIONS.PROJECT_APP_ADMIN,
};

/**
 * Membership, then the App leaf: the leaf is the only permission gate, so a
 * custom role that holds project.app.deploy alone may deploy. Returns the loaded project on
 * success, or the Response the route must return:
 *   • 404 — the project does not exist or the caller is not a member (a
 *     non-member must not be able to distinguish the two).
 * A permission denial still throws (403) from assertProjectCapability.
 */
export async function authorizedProject(c: Context<AppEnv>, projectId: string, permission: AppPermission = 'read') {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, APP_PERMISSION_ACTION[permission]);
  return loaded;
}

/** Authorize the project before looking up its visible App; keep the loaded actor. */
export async function withVisibleApp<T>(
  c: Context<AppEnv>, projectId: string, appId: string,
  permission: AppPermission, use: AppUse,
  run: (loaded: Exclude<Awaited<ReturnType<typeof authorizedProject>>, Response>, app: NonNullable<Awaited<ReturnType<typeof visibleApp>>>) => Promise<T>,
) {
  const loaded = await authorizedProject(c, projectId, permission);
  if (loaded instanceof Response) return loaded;
  const app = await visibleApp(projectId, appId, loaded, use);
  if (!app) return c.json({ error: 'Not found' }, 404);
  return run(loaded, app);
}

/**
 * Naming project secrets in a deployment hands their plaintext values to code
 * the caller ships: the App and its release command (whose output lands in the
 * deployment events). So it takes `project.secret.read` on top of deploy, and
 * an agent session names only the secrets its own grant delivers to it.
 * Returns the agent's 403 or null; a missing `project.secret.read` throws 403
 * like assertProjectCapability. GHSA-vx77-8x4h-qf94.
 */
export async function secretMappingRefusal(
  c: Context<AppEnv>,
  loaded: { userId: string; row: { accountId: string } },
  projectId: string,
  secrets: Record<string, string> | undefined,
): Promise<Response | null> {
  const identifiers = Object.values(secrets ?? {});
  if (identifiers.length === 0) return null;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SECRET_READ);
  const grant = getAgentGrant(c);
  const denied = identifiers.filter((identifier) => !agentMayUseEnv(grant, identifier));
  if (denied.length === 0) return null;
  // One ask per request: the first denied secret, and every denied name listed.
  const ask = requestAccessFields('secret', denied[0]!);
  return c.json({
    error: `Agent "${grant!.agent}" is not granted the secret(s) ${denied.join(', ')}. Ask for each: ${denied.map((name) => requestAccessFields('secret', name).ask).join(' ; ')}`,
    code: 'agent_secret_not_granted',
    denied,
    ...ask,
  }, 403);
}

/** A live App of the project, whoever asks. */
export async function scopedApp(projectId: string, appId: string) {
  const [row] = await db
    .select()
    .from(apps)
    .where(and(eq(apps.appId, appId), eq(apps.projectId, projectId), isNull(apps.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * The App a caller may act on, or null. Holding project.app.read is necessary
 * but not sufficient: the App access policy decides WHICH Apps in the project
 * the caller sees (see appVisibleToUser). An App the caller cannot see answers
 * 404, never 403 — a member must not learn that a teammate's private App
 * exists from the status code.
 */
export async function visibleApp(projectId: string, appId: string, viewer: string | AppViewer, use: AppUse = 'manage') {
  const row = await scopedApp(projectId, appId);
  if (!row) return null;
  return (await appVisibleToViewer(row, viewer, use)) ? row : null;
}

/**
 * What a route does with the App. `open`: show it, sign in to it, mint its
 * token, read its events. `manage`: change its policy, name, deployments,
 * domains or credentials, or delete it. An agent's `apps` grant opens an
 * App; only the App policy for the agent itself lets it manage one.
 */
export type AppUse = 'open' | 'manage';

/** The caller of an App route: its user and the request's actor. */
export type AppViewer = { userId: string; actor?: Actor | null };

/**
 * Does the caller see this App? A person: the App access policy for them. An
 * agent acting as itself (iam/acting-writer.ts): the Apps its own `apps`
 * grant names, the Apps the policy shows its service account (its own, the
 * project's), and the Apps the person it acts for sees. Seeing is not
 * opening: an App it sees only through that person refuses it with the
 * request to make (`agent_app_not_granted`), never with a 404 that hides
 * what it may ask for.
 */
export async function appVisibleToViewer(
  row: Parameters<typeof appVisibleToUser>[0] & { slug?: string | null },
  viewer: string | AppViewer,
  use: AppUse = 'manage',
): Promise<boolean> {
  if (typeof viewer === 'string') return appVisibleToUser(row, viewer);
  const agent = actingAgentOf(viewer.actor);
  if (!agent) return appVisibleToUser(row, viewer.userId);
  // Managing: the App policy for the agent itself (its own Apps, the project's). Never its grant, never its person's view.
  if (use === 'manage') return appVisibleToUser(row, agent.serviceAccountId);
  if (agent.grant && agentMayOpenApp(agent.grant, row.slug)) return true;
  if (await appVisibleToUser(row, agent.serviceAccountId)) return true;
  if (viewer.userId === agent.serviceAccountId || !(await appVisibleToUser(row, viewer.userId))) return false;
  // Only a person who still reads the project lends the App's existence.
  return (await authorize(actorForUser(viewer.userId, row.accountId), PROJECT_ACTIONS.PROJECT_READ, { type: 'project', id: row.projectId })).allowed;
}

/** 409 `app_capability_unsupported` when the App lacks `capability`, else null. */
export function capabilityRefusal(
  c: Context<AppEnv>,
  capability: AppCapability,
  hostingType: AppHostingType | null = null,
  app?: { externalUrl: string | null; externalFrameable: boolean },
) {
  const external = app?.externalUrl ? { frameable: app.externalFrameable } : null;
  if (appCapabilities(hostingType, false, external).includes(capability)) return null;
  return c.json(capabilityUnsupportedBody(capability), 409);
}
