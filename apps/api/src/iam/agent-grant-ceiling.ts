/**
 * Non-escalation: a governed agent writes into any agent's grant only what it
 * holds itself.
 *
 * `kortix_permissions` is the real limit of a governed agent (its default
 * ceiling is every grantable action, see agent-principal.ts). A principal that
 * may rewrite a grant without this bound may hand itself `all`: an agent with
 * `project.agent.write` + `project.gitops.merge` merged a CR raising itself to
 * `all`, and one with a narrow `secrets:` list granted itself another secret
 * (Strix, staging promotion #9016, 2026-10-03). People are bounded the same way
 * by `assertWriterMayAssign` in IAM.
 *
 * Every path that writes an agent grant checks the grants before and after
 * the write: a route through `assertNoGrantEscalation`
 * (`middleware/agent-grant-ceiling.ts`), the change request merge service
 * and the config write path through `assertNoGrantEscalationBy` here. Only
 * ADDED items are checked: narrowing, disabling or removing an agent is
 * allowed. An agent dropped from a governed manifest resolves to an empty
 * grant: a narrowing.
 *
 * Two grants are not per agent. Both sides of every write path come from the
 * shared builder (`grantsByAgent`, an `AgentGrantMap`), which carries them:
 * - Governance. A manifest that declares agents (or holds an agent error, or
 *   does not read) governs them; one that declares none runs every agent with
 *   no grant (unrestricted up to the launcher's role, `grantFromLoadedAgents`).
 *   A write from governed to ungoverned is a widening, allowed only to a
 *   writer that holds every grant (`holdsEveryGrant`).
 * - The `default` session. It runs with the grant of `default_agent`, or with
 *   no restriction when none names an enabled agent. It is checked as one
 *   more target: naming `default_agent` where none was, removing it, or
 *   pointing it at a wider agent adds what the writer must hold.
 * A person, and a session that borrows a person's authority, is bounded on
 * Kortix permissions only, through the same widenings
 * (`kortixPermissionsBeyondCaller`, 403 `grant_exceeds_own_access`).
 */
import type { AgentGrant } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { toLegacyAction, toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { AgentGrantMap } from './agent-grant-map';
import { authorize } from './authorize';
import { buildDenialError } from './denial-message';
import type { Actor } from './actor';
import { DEFAULT_TARGET, findGrantEscalation, findPermissionBeyond, grantAdditions, POLICY_SET_WRITE_PERMISSION, type GrantEscalation } from './grant-escalation';

// The request readers `isGovernedAgentWriter` and `assertNoGrantEscalation`
// read the Hono context, so they live in `middleware/agent-grant-ceiling.ts`;
// route handlers import them from there. Not re-exported here: the change
// request merge service (projects/change-request-merge.ts) imports this module,
// and the worker must not load the request middleware.

// The grant comparison lives in `grant-escalation.ts`, which loads no HTTP layer.
export {
  changedPolicySet,
  DEFAULT_TARGET,
  findGrantEscalation,
  findPermissionBeyond,
  grantAdditions,
  holdsEveryGrant,
  POLICY_SET_WRITE_PERMISSION,
  type GrantDimension,
  type GrantEscalation,
  type PermissionBeyond,
} from './grant-escalation';

/**
 * The 403 text for the `default` target, worded from the outcome: what a
 * default session would run with after the change, and why (`default_agent`
 * is missing, names no enabled agent, or names an agent with a wider grant).
 */
function defaultSessionDenial(writer: string, escalation: GrantEscalation, after: AgentGrantMap['governance'] | null): string {
  const item = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  const unrestricted = after !== null && after.defaultGrant === null;
  const name = after?.defaultAgent ?? null;
  const why = !after
    ? 'default_agent changed'
    : name === null
      ? 'kortix.yaml sets no default_agent'
      : unrestricted
        ? `default_agent "${name}" names no enabled agent`
        : `default_agent "${name}" names an agent with a wider grant`;
  const runs = unrestricted ? `no restriction (it would gain ${item})` : item;
  return `After this change a default session would run with ${runs}, which agent "${writer}" does not hold: ${why}. Only a writer that holds it may make this change.`;
}

/** A governed agent principal that writes a grant: the request's actor and its own agent grant. */
export interface GovernedAgentWriter {
  actor: Actor;
  grant: AgentGrant;
}

/**
 * 403 `agent_grant_escalation` when a governed agent's write would give any
 * agent a permission, connector, secret, App or subagent the writer does not hold. A
 * no-op when `governed` is null (every other caller).
 */
export async function assertNoGrantEscalationBy(
  governed: GovernedAgentWriter | null,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  if (!governed) return;
  const { actor } = governed;
  const writer = governed.grant;
  const escalation = await findGrantEscalation({
    writer,
    writerMayPerform: async (action) => (await authorize(actor, action, { type: 'project', id: projectId })).allowed,
    allPermissions: AGENT_DEFAULT_CEILING,
    before,
    after,
  });
  if (!escalation) return;
  if (escalation.dimension === 'governance') {
    throw buildDenialError(
      'project.agent.write',
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot leave the workspace with no agent in its agents map: every agent would then run with no grant. Only a writer that holds every grant may.`,
    );
  }
  if (escalation.target === DEFAULT_TARGET && escalation.dimension !== 'policy_sets') {
    throw buildDenialError(
      escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
      'agent_grant_escalation',
      defaultSessionDenial(writer.agent, escalation, after instanceof AgentGrantMap ? after.governance : null),
    );
  }
  if (escalation.dimension === 'policy_sets') {
    throw buildDenialError(
      POLICY_SET_WRITE_PERMISSION,
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot change the rule set of agent "${escalation.target}" on connector "${escalation.item}": a person picks the rules an agent runs under, on the connector's Access tab.`,
    );
  }
  if (escalation.dimension === 'permissions' && escalation.target === writer.agent && writer.permissions === 'all' && after.get(writer.agent)?.permissions !== 'all') {
    throw buildDenialError(
      escalation.item,
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot move its own Kortix permissions from all to a list: under all, an admin change asks a person first, and a list runs "${escalation.item}" without asking. A person makes this change.`,
    );
  }
  const what = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  throw buildDenialError(
    escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
    'agent_grant_escalation',
    `Agent "${writer.agent}" cannot grant ${what} to agent "${escalation.target}": it does not hold it. An agent grants only what it holds.`,
  );
}

/**
 * Agent-only actions: no role a person holds carries one. A person gives one
 * to an agent when they hold the action that gives a person the same reach.
 * `project.session.list` lets an agent session list every session of the
 * workspace (`GET /workspaces/:id/sessions`); a person lists every session
 * with `project.members.manage` (`scope=project`, `project-sessions.ts`).
 */
const PERSON_REACH_OF_AGENT_ACTION: Readonly<Record<string, string>> = { 'project.session.list': 'project.members.manage' };

/**
 * True when `actor` may give an agent `action` (either spelling): it holds the
 * action, or, for an agent-only action, the action that gives a person the
 * same reach.
 */
export async function callerMayGive(actor: Actor, projectId: string, action: string): Promise<boolean> {
  const project = { type: 'project' as const, id: projectId };
  if ((await authorize(actor, action, project)).allowed) return true;
  const reach = PERSON_REACH_OF_AGENT_ACTION[toLegacyAction(action)];
  return reach !== undefined && (await authorize(actor, reach, project)).allowed;
}

/**
 * The first Kortix permission a write adds to one agent's grant that the
 * caller may not give ({@link callerMayGive}), in its workspace name, or null.
 * Any caller, a person included, gives an agent only what it holds: the rule
 * of `POST /agents/:name/grants` (403 `grant_exceeds_own_access`). A
 * people-only action is compared like any other: a run of the agent a person
 * approved may use it (`authorize` step 1b). `all` adds every action of the
 * agent ceiling, people-only ones included.
 */
export async function kortixPermissionBeyondCaller(
  actor: Actor,
  projectId: string,
  before: AgentGrant | undefined,
  after: AgentGrant | undefined,
): Promise<string | null> {
  if (!after) return null;
  const added = grantAdditions(before, after).permissions;
  for (const action of added === 'all' ? [...AGENT_DEFAULT_CEILING] : added) {
    if (!(await callerMayGive(actor, projectId, action))) return toWorkspaceAction(action);
  }
  return null;
}

/** What a caller gives beyond itself ({@link kortixPermissionsBeyondCaller}): the agent (`default` for the default session) and the action in its workspace name. */
export interface CallerBeyond {
  agent: string;
  action: string;
  /** The write leaves a governed manifest with no agent in its agents map. */
  governance: boolean;
}

/**
 * {@link kortixPermissionBeyondCaller} for a whole write, `before` to `after`
 * (`findPermissionBeyond`): every agent the write leaves declared, a
 * governed manifest left ungoverned (every agent then runs with no grant, so
 * the caller must hold every agent action), and the grant a `default` session
 * runs with. The shared config save (`config-source/apply-change.ts` check 4)
 * and a change request's merge ask it of every writer a governed agent's
 * ceiling does not already bound; the file editor's commit on a workspace
 * served from git and the agent routes' commits there ask it through
 * {@link assertCallerGivesOnlyWhatItHolds}. So no way to change an agent file
 * through Kortix (the agent page, a Files save, the CLI, a merge) gives an
 * agent more than its writer holds. A `git push` to the default branch is not
 * read here. My Kortix counts as an agent like any other: turning it on
 * (`builtin_agents.my_kortix`) gives its platform grant, every action, and a
 * run nobody drives acts as its own service account, at its role or the
 * default ceiling (`authorize` 5a), never capped by a person.
 */
export async function kortixPermissionsBeyondCaller(
  actor: Actor,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<CallerBeyond | null> {
  const found = await findPermissionBeyond({
    mayGive: (action) => callerMayGive(actor, projectId, action),
    allPermissions: AGENT_DEFAULT_CEILING,
    before,
    after,
  });
  return found && { agent: found.target, action: toWorkspaceAction(found.action), governance: found.governance };
}

/** The 403 `grant_exceeds_own_access` text for {@link kortixPermissionsBeyondCaller}'s answer. */
export function callerBeyondMessage(beyond: CallerBeyond): string {
  const lacks = `You do not hold ${beyond.action} yourself`;
  if (beyond.governance) {
    return `${lacks}, so you cannot leave kortix.yaml with no agent in its agents map: every agent would then run with no restriction. Only a writer that holds every agent action may.`;
  }
  if (isMyKortixAgentName(beyond.agent)) {
    return `${lacks}, so you cannot turn on My Kortix (builtin_agents.my_kortix): it holds every action an agent may hold. Only a writer that holds every agent action may.`;
  }
  if (beyond.agent === DEFAULT_TARGET) {
    return `${lacks}, so you cannot make a default session run with it: default_agent would then name no enabled agent, or an agent whose grant you do not hold.`;
  }
  return `${lacks}, so you cannot give it to agent "${beyond.agent}".`;
}

/** Throws 403 `grant_exceeds_own_access` when a write gives more than `actor` holds ({@link kortixPermissionsBeyondCaller}). */
export async function assertCallerGivesOnlyWhatItHolds(
  actor: Actor,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  const beyond = await kortixPermissionsBeyondCaller(actor, projectId, before, after);
  if (beyond) throw buildDenialError(beyond.action, 'grant_exceeds_own_access', callerBeyondMessage(beyond));
}

/**
 * The ceiling of any save that changes the agent grants a manifest holds,
 * `before` to `after`: a governed agent grants only what it holds
 * ({@link assertNoGrantEscalationBy}, 403 `agent_grant_escalation`); every
 * other writer gives an agent only the Kortix permissions it holds
 * ({@link assertCallerGivesOnlyWhatItHolds}, 403 `grant_exceeds_own_access`).
 * For a save path that runs neither check of its own (the file editor's
 * commit on a workspace served from git).
 */
export async function assertWriterMayGiveGrants(
  actor: Actor,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  const credential = actor.credential;
  const governed = credential.kind === 'agent_session' && credential.agentPrincipal === true && credential.agentGrant ? { actor, grant: credential.agentGrant } : null;
  if (governed) return assertNoGrantEscalationBy(governed, projectId, before, after);
  await assertCallerGivesOnlyWhatItHolds(actor, projectId, before, after);
}
