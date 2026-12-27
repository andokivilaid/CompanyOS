/**
 * What a trigger or event handler may reach, asked of whoever builds it and
 * again of its owner at every automatic fire.
 *
 * The agent it starts: `default` resolves exactly as session creation
 * resolves it (KRTX-1720): kortix.yaml's `default_agent` first; the metadata
 * mirror, which can lag a git push, only when the manifest names none. Every
 * path that lets someone start a handler's agent (create, manual run, an emit,
 * an automatic fire) asks about this name, never the `default` sentinel.
 *
 * The App it names (an App target, or the App a `type: app` trigger hears):
 * the App routes' own gate, `project.app.read` plus the App's access policy,
 * and an agent session's App grant. A refusal reads as a missing App, so a
 * teammate's private App is never disclosed.
 *
 * A config change saved whole (a held change's merge) asks the person who
 * saves it the agent and pinned-session checks of the trigger routes, for
 * each trigger it adds or changes ({@link triggerAgentRefusal}).
 */
import { isDeepStrictEqual } from 'node:util';
import { apps, projectSessions } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { appVisibleToUser, isAppAdmin } from '../../apps/access';
import { authorize } from '../../iam';
import { agentMayOpenApp } from '../../iam/agent-scope';
import { getAgentGrant } from '../../middleware/agent-scope';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { isMyKortixAgentName } from '@kortix/shared';
import { db } from '../../shared/db';
import { projectCapabilityAllowed } from './http-project-access';
import type { Actor } from '../../iam/actor';
import { actorForUser } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam';
import type { GitTriggerSpec } from '../trigger-types';
import { assertActorMayRunAgent, resolveAndAuthorizeAgentAs } from './agent-access';
import { assertMayRunAgent } from './http-agent-access';
import type { ProjectRow } from './serializers';
import { readableSession } from './session-visibility';

/**
 * `fresh`: read kortix.yaml at the branch tip (a person creating or firing a
 * handler, rare and deliberate). Otherwise the mirrored manifest, as every
 * emit and every automatic fire would otherwise pay a git round trip.
 */
export async function resolveHandlerAgent(project: ProjectRow, agent: string, opts: { fresh?: boolean } = {}): Promise<string> {
  if (agent !== 'default') return agent;
  // Loaded here, not at the top: only `default` needs the manifest.
  const [{ loadProjectAgents }, { withProjectGitAuth }, { servedConfigVolumeHead }] = await Promise.all([
    import('../agents'),
    import('./git'),
    import('./config-volume-head'),
  ]);
  // A workspace served from its config volume reads the volume head: no git credential is resolved for it.
  // The flag comes from the row's metadata, so a git workspace runs no added query.
  const reader = (await servedConfigVolumeHead(project)) ? project : await withProjectGitAuth(project);
  const manifest = await loadProjectAgents(reader, opts.fresh ? { forceRefresh: 'tip-proof' } : {}).catch(() => null);
  return handlerAgentWith(project, agent, manifest?.defaultAgent ?? null);
}

/**
 * The agent a handler that declares `agent` starts, given the `default_agent`
 * of its kortix.yaml (`manifestDefault`, null when it names none): `agent`
 * itself, or for `default` the manifest's default, then the metadata mirror.
 */
export async function handlerAgentWith(project: ProjectRow, agent: string, manifestDefault: string | null): Promise<string> {
  if (agent !== 'default') return agent;
  // Loaded here, not at the top: session-create is a large module graph.
  const { resolveSessionAgentName } = await import('./session-create');
  const mirrored = (project.metadata as Record<string, unknown> | null)?.default_agent;
  return resolveSessionAgentName({
    requestedAgent: null,
    manifestDefaultAgent: manifestDefault?.trim() || null,
    mirroredDefaultAgent: typeof mirrored === 'string' && mirrored.trim() ? mirrored.trim() : null,
  });
}

/** What a trigger of kortix.yaml starts, as the trigger routes ask it (`extractTriggers`). */
export type TriggerStart = Pick<GitTriggerSpec, 'slug' | 'path' | 'type' | 'agent' | 'target' | 'sessionMode' | 'pinnedSessionId'>;

/** The triggers of one config (`extractTriggers`), and the `default_agent` its kortix.yaml names (null: none). */
export interface ConfigTriggers {
  specs: GitTriggerSpec[];
  defaultAgent: string | null;
}

/**
 * A trigger a config change adds or changes that its writer may not start:
 * the action asked (`project.trigger.create` for a new trigger,
 * `project.trigger.update` for a changed one) and the check that refused it.
 * `agent`: the writer may not run the handler agent `agent` (`default`
 * resolved). `session`: the writer may not read the pinned session, or it
 * no longer exists. `session_agent`: the writer may not run the pinned
 * session's agent.
 */
export interface TriggerAgentRefusal {
  trigger: TriggerStart;
  action: string;
  refused: 'agent' | 'session' | 'session_agent';
  agent: string | null;
}

/** What the trigger routes read from the request for the trigger checks. */
export interface TriggerCheckCaller {
  /** `callerKortixSessionId(c)`: the session a token is bound to; null for a person. A pinned session is read with it. */
  binding: string | null;
  /** `c.get('onBehalfOfUserId')`: the person an agent session acts for. Undefined: read from the credential. */
  onBehalfOfUserId: string | null | undefined;
}

/** A person's request: no session binding, no on-behalf-of user. The merge of a held change (its route refuses a session principal). */
export const PERSON_CALLER: TriggerCheckCaller = { binding: null, onBehalfOfUserId: null };

/**
 * The agent and pinned-session checks POST and PATCH /triggers ask the caller
 * who writes a trigger, asked of `actor` for a config change saved whole (a
 * config save, `config-trigger-check.ts`; a held change's merge), for each
 * trigger `after` adds or changes
 * against `before`, in slug order, as the routes ask them:
 * - A pinned trigger's session must be one `actor` may read
 *   (`readableSession`: not deleted), on any change of the trigger, a new
 *   prompt or schedule included, as PATCH /triggers reads it on every edit.
 * - When the trigger is new or starts something else (another handler
 *   agent, `default` resolved by each side's own `default_agent`; another
 *   type, App target, session mode or pinned session): a pinned trigger's
 *   session agent must be one `actor` may run (`resolveAndAuthorizeAgentAs`);
 *   a trigger with no pin and no App target, its handler agent
 *   (`assertActorMayRunAgent`). An App target asks no agent, as POST
 *   /triggers asks none for it.
 * A removed trigger, and one whose spec is the same (another declaring file
 * aside), ask nothing. The first refusal, or null.
 *
 * `caller` is what the trigger routes read from the request for these checks:
 * an agent session's token reads a pinned session as its own binding reads it
 * (`guardSession`), and the agent checks ask for the person it acts for.
 */
export async function triggerAgentRefusal(
  actor: Actor,
  loaded: { row: ProjectRow; userId: string },
  before: ConfigTriggers,
  after: ConfigTriggers,
  caller: TriggerCheckCaller,
): Promise<TriggerAgentRefusal | null> {
  const project = loaded.row;
  const was = new Map(before.specs.map((spec) => [spec.slug, spec]));
  for (const trigger of after.specs) {
    const agent = await handlerAgentWith(project, trigger.agent, after.defaultAgent);
    const prev = was.get(trigger.slug);
    const starts = !prev || (await startsOtherwise(project, prev, before.defaultAgent, trigger, agent));
    const pinnedId = trigger.sessionMode === 'pinned' ? trigger.pinnedSessionId : null;
    // Any edit of a pinned trigger reads its session, as PATCH /triggers does; the agent checks need `starts`.
    if (!starts && !(pinnedId && !sameTrigger(prev!, trigger))) continue;
    const action = prev ? PROJECT_ACTIONS.PROJECT_TRIGGER_UPDATE : PROJECT_ACTIONS.PROJECT_TRIGGER_CREATE;
    if (pinnedId) {
      const pinned = await readableSession({ ...loaded, actor }, pinnedId, caller.binding);
      if (!pinned) return { trigger, action, refused: 'session', agent: null };
      const { agentName, spaceId } = pinned.row;
      if (starts && !(await passes(() => resolveAndAuthorizeAgentAs(actor, caller.onBehalfOfUserId, loaded, project.projectId, null, agentName, action, spaceId)))) {
        return { trigger, action, refused: 'session_agent', agent: agentName };
      }
    } else if (!trigger.target) {
      if (!(await passes(() => assertActorMayRunAgent(actor, caller.onBehalfOfUserId, project.projectId, agent, action)))) return { trigger, action, refused: 'agent', agent };
    }
  }
  return null;
}

/** Whether two specs of one slug say the same: every field but `path`, the file that declares it. */
function sameTrigger(a: GitTriggerSpec, b: GitTriggerSpec): boolean {
  return isDeepStrictEqual({ ...a, path: '' }, { ...b, path: '' });
}

/** Does `trigger` start something other than `prev` did: another handler agent (`agent` against `prev`'s, resolved by `prevDefault`), type, App target, session mode or pinned session? The trigger routes ask again for each. */
async function startsOtherwise(project: ProjectRow, prev: TriggerStart, prevDefault: string | null, trigger: TriggerStart, agent: string): Promise<boolean> {
  return (
    (await handlerAgentWith(project, prev.agent, prevDefault)) !== agent ||
    prev.type !== trigger.type ||
    JSON.stringify(prev.target ?? null) !== JSON.stringify(trigger.target ?? null) ||
    prev.sessionMode !== trigger.sessionMode ||
    (prev.pinnedSessionId ?? null) !== (trigger.pinnedSessionId ?? null)
  );
}

/** False when `check` throws the 403 of an agent check (`agent_not_accessible`, `no_agent_access`); any other error throws. */
async function passes(check: () => Promise<unknown>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) return false;
    throw err;
  }
}

/** May the caller start, through a handler, the agent `agent` names? Throws `403 agent_not_accessible`; returns the agent. */
export async function authorizeHandlerAgent(c: Context, loaded: { row: ProjectRow; userId: string }, agent: string, action: string): Promise<string> {
  const name = await resolveHandlerAgent(loaded.row, agent, { fresh: true });
  await assertMayRunAgent(c, loaded.row.accountId, loaded.row.projectId, name, action);
  return name;
}

/**
 * Why a runtime handler's owner may no longer start its agent, or null when
 * they may: an automatic fire re-asks, so a grant withdrawn after the handler
 * was built stops it.
 */
export async function ownerAgentRefusal(project: ProjectRow, ownerUserId: string, agent: string): Promise<string | null> {
  const name = await resolveHandlerAgent(project, agent);
  const actor: Actor = actorForUser(ownerUserId, project.accountId);
  try {
    await assertActorMayRunAgent(actor, null, project.projectId, name, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE);
    return null;
  } catch {
    return `this handler's owner may not run the ${name} agent`;
  }
}

async function liveApp(projectId: string, slug: string) {
  const [row] = await db
    .select({ appId: apps.appId, accountId: apps.accountId, projectId: apps.projectId, accessMode: apps.accessMode, createdBy: apps.createdBy })
    .from(apps)
    .where(and(eq(apps.projectId, projectId), eq(apps.slug, slug), isNull(apps.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * May this person bind a handler that calls the App? Its access policy, except
 * a password App: the handler would call it past its password, so only its
 * owner or an App admin (a project manager) may.
 */
async function personMayCall(app: NonNullable<Awaited<ReturnType<typeof liveApp>>>, userId: string): Promise<boolean> {
  if (app.accessMode === 'password') return app.createdBy === userId || (await isAppAdmin(app, userId));
  return appVisibleToUser(app, userId);
}

const missingApp = (slug: string) => `No App "${slug}" in this project. Create or deploy it first: kortix apps deploy ${slug}`;

/**
 * Why the caller may not bind a handler to App `slug`, or null when they may.
 * A person: `project.app.read` and the App's access policy. An agent session:
 * as the App routes judge it, by its own App grant; My Kortix acts for its
 * person with exactly their rights (AGENT = HUMAN), so it is judged as that
 * person. An agent refused for an App its person may use is told how to
 * grant it; anyone else reads the App as missing.
 */
export async function handlerAppProblem(c: Context, loaded: { row: ProjectRow; userId: string }, slug: string): Promise<string | null> {
  const app = await liveApp(loaded.row.projectId, slug);
  if (!app) return missingApp(slug);
  const grant = getAgentGrant(c);
  const person = getRequestOnBehalfOf(c);
  const personMay = async (userId: string) =>
    (await authorize(actorForUser(userId, loaded.row.accountId), PROJECT_ACTIONS.PROJECT_APP_READ, { type: 'project', id: loaded.row.projectId })).allowed &&
    (await personMayCall(app, userId));
  if (!grant) {
    const allowed =
      (await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_APP_READ)) &&
      (await personMayCall(app, loaded.userId));
    return allowed ? null : missingApp(slug);
  }
  if (isMyKortixAgentName(grant.agent) && person) return (await personMay(person)) ? null : missingApp(slug);
  const allowed =
    (await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_APP_READ)) &&
    // A password App is never an agent's to call: its password stands for people.
    app.accessMode !== 'password' &&
    (app.accessMode === 'project' || app.accessMode === 'public' || agentMayOpenApp(grant, slug));
  if (allowed) return null;
  if (person && (await personMay(person))) {
    return `Agent "${grant.agent}" has no grant for App "${slug}": add the App to agents.${grant.agent}.apps in kortix.yaml, or share the App with the workspace.`;
  }
  return missingApp(slug);
}

/** Why a runtime handler's owner may no longer reach App `slug`, or null when they may. */
export async function ownerAppRefusal(project: ProjectRow, ownerUserId: string, slug: string): Promise<string | null> {
  const app = await liveApp(project.projectId, slug);
  if (!app) return `App "${slug}" is gone`;
  const verdict = await authorize(actorForUser(ownerUserId, project.accountId), PROJECT_ACTIONS.PROJECT_APP_READ, { type: 'project', id: project.projectId });
  return verdict.allowed && (await personMayCall(app, ownerUserId)) ? null : `this handler's owner may not use App "${slug}"`;
}

/**
 * The run authorizer of an event a person wrote (a prompt, a channel message,
 * a goal): they may not start, through a handler, an agent they may not run
 * themselves. Memoized per agent for one event.
 */
type HandlerSpec = { agent: string; sessionMode?: string | null; pinnedSessionId?: string | null; target?: { app?: string | null } | null };

/** The agent a handler starts: a pinned session's own agent, else its declared one (`default` resolved). */
export async function handlerAgentName(project: ProjectRow, spec: HandlerSpec): Promise<string> {
  const pinned = spec.sessionMode === 'pinned' && spec.pinnedSessionId ? await pinnedSessionAgent(project.projectId, spec.pinnedSessionId) : null;
  return pinned ?? resolveHandlerAgent(project, spec.agent);
}

export function personRunAuthorizer(project: ProjectRow, userId: string): (spec: HandlerSpec) => Promise<string | null> {
  const verdicts = new Map<string, Promise<string | null>>();
  const actor = actorForUser(userId, project.accountId);
  return async (spec) => {
    // An App target runs code: the author must be allowed to use that App.
    if (spec.target?.app) {
      const refusal = await ownerAppRefusal(project, userId, spec.target.app);
      return refusal ? `the person who wrote this event may not use App "${spec.target.app}", so it does not run through this handler` : null;
    }
    const name = await handlerAgentName(project, spec);
    let verdict = verdicts.get(name);
    if (!verdict) {
      verdict = assertActorMayRunAgent(actor, null, project.projectId, name, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE)
        .then(() => null)
        .catch(() => `the person who wrote this event may not run the ${name} agent, so it does not start through this handler`);
      verdicts.set(name, verdict);
    }
    return verdict;
  };
}

/** The agent of a pinned session, whatever its state: the agent a pinned fire runs. Null when the session is gone. */
export async function pinnedSessionAgent(projectId: string, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  return row?.agentName ?? null;
}
