/**
 * THE one way an existing session changes its agent (KRTX-5912).
 *
 * Every client reaches it: `PUT …/sessions/:id/agent` (web and mobile pickers,
 * the SDK's `switchAgent`, `kortix sessions agent`), a prompt whose
 * `overrides.agent` names another agent (`POST …/prompts`, older clients and
 * the SDK's `setAgent` + `send`), and Slack's "Switch agent" in a thread. The
 * conversation stays; `project_sessions.agent_name` moves and the next turns
 * run the new agent with its own prompt, tools, connectors and secrets.
 *
 * Ordering: a switch is accepted only while nothing of the session's queue is
 * waiting or running, so every accepted prompt runs on the agent the session
 * had when the prompt was accepted (`session-agent-lock.ts` keeps the order).
 * A box that does not answer may still work, or start on the old agent: only a
 * session whose box is stopped, and not on its way up, takes the agent at its
 * next start. Any other refuses the switch. A box wakes with the config it had:
 * the switch marks it (`shared/switched-agent.ts`), and it loads the agent before
 * its next turn.
 * A refusal changes nothing and names why, also when the running box does not
 * load the agent.
 */
import { randomUUID } from 'node:crypto';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, exists, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { db } from '../../shared/db';
import { sessionHasWaitingMessage } from '../session-lifecycle/inbox-rows';
import { runtimeWakeInProgress } from '../session-lifecycle/runtime-wake-fence';
import { readRuntimeAgentNames } from '../session-lifecycle/runtime-client';
import { patchedSandboxMetadata } from '../session-lifecycle/status-transitions';
import { RUNNING_SANDBOX_STATUSES } from '../session-turn-ledger';
import { resolveAndAuthorizeAgentAs } from './agent-access';
import { loadProjectRow } from './project-access';
import { PROVISIONING_SESSION_STATUSES } from './session-status';
import { loadVisibleSession, sessionIsTombstoned } from './session-visibility';
import { agentLaunchableInProject } from './session-token-grant';
import { mayChangeSessionModel } from './session-model-change';
import { agentSwitchInProgress, keepAgentSwitch, moveAgent, promptAccepted, restoreAgent, SessionAgentMoved, settleAgentSwitch, SWITCH_IN_PROGRESS, withSessionAgent, type SessionAgentTx } from './session-agent-lock';
import { loadConvergenceTarget } from './session-config-convergence';
import { readSandboxConfigState, reloadDetail, reloadSessionConfig, type SessionReloadResult } from './session-reload';
import { noteAgentSwitched, ownerMayUseAgent } from '../../config-releases/repoint';
import { viewAgentSwitchRefusal } from '../../config-releases/view';
import { logger } from '../../lib/logger';
import { errorMessage } from '../../shared/error-message';
import { SWITCHED_AGENT_KEY, type SwitchedAgent, switchedAgentOf } from '../../shared/switched-agent';
import type { ProjectRow, ProjectSessionRow } from './serializers';

export interface SessionAgentSwitched {
  ok: true;
  agent_name: string;
  previous_agent: string | null;
  /** True when the running box loaded the agent now; false when it applies at the next start. */
  applied_live: boolean;
  detail?: string;
}

export interface SessionAgentSwitchRefused {
  ok: false;
  status: 400 | 403 | 409;
  body: { error: string; code: string };
}

const refused = (status: SessionAgentSwitchRefused['status'], code: string, error: string): SessionAgentSwitchRefused => ({
  ok: false,
  status,
  body: { error, code },
});

/** The project and session fields the switch reads. */
type SwitchProject = Pick<ProjectRow, 'projectId' | 'accountId' | 'repoUrl' | 'defaultBranch' | 'manifestPath' | 'metadata'>;
type SwitchSession = Pick<ProjectSessionRow, 'agentName' | 'createdBy' | 'baseRef' | 'spaceId' | 'metadata'>;

/**
 * Does the session's box run, or is one on its way up? A new box has no row until it is allocated: the session's own
 * status says so. A wake leaves the row `stopped` until the provider confirms the box: its lease says so.
 */
function boxRunsOrStarts(sessionStatus: string | null, box: { status: string; metadata: Record<string, unknown> | null } | undefined): boolean {
  if (PROVISIONING_SESSION_STATUSES.some((status) => status === sessionStatus)) return true;
  return !!box && (RUNNING_SANDBOX_STATUSES.has(box.status) || runtimeWakeInProgress(box.metadata));
}

/**
 * Move the session from `from` to `to`, or say why not. `live`: the box answered and still has to load the agent.
 * One that did not answer moves only when none runs or starts. That is read here, not at the probe: a start that is
 * not seen here takes its agent after the move, a new box from the session row and a woken one from its mark.
 */
function claimSwitch(input: { sessionId: string; from: string; to: string; live: boolean; promptKey?: string }) {
  const { sessionId, from, to } = input;
  type Claim = { outcome: 'moved'; switchId: string | null; markBefore: SwitchedAgent | null } | { outcome: 'already' } | { outcome: 'changed' } | { outcome: 'waiting' } | { outcome: 'silent' };
  return withSessionAgent<Claim>(sessionId, 'update', async (tx, session) => {
    // A retry of a prompt already accepted moves nothing, whatever the session runs now.
    if (input.promptKey && (await promptAccepted(input.promptKey, tx))) return { outcome: 'already' };
    if (session.switching) return SWITCH_IN_PROGRESS;
    if (session.agentName === to) return { outcome: 'already' };
    if (session.agentName !== from) return { outcome: 'changed' };
    if (await sessionHasWaitingMessage(sessionId, tx)) return { outcome: 'waiting' };
    const [box] = await tx.select({ status: sessionSandboxes.status, metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId)).limit(1);
    if (!input.live && boxRunsOrStarts(session.status, box)) return { outcome: 'silent' };
    const switchId = input.live ? randomUUID() : null;
    await moveAgent(tx, sessionId, to, switchId);
    await markBox(sessionId, { name: to, loaded: false }, tx);
    return { outcome: 'moved', switchId, markBefore: switchedAgentOf(box?.metadata) };
  });
}

/** Set the box's mark (null: remove it). `loaded: true` lands only while the session still saves that agent. */
async function markBox(sessionId: string, mark: SwitchedAgent | null, exec: Pick<SessionAgentTx, 'update'> = db): Promise<void> {
  await exec
    .update(sessionSandboxes)
    .set({ metadata: patchedSandboxMetadata(mark ? { merge: { [SWITCHED_AGENT_KEY]: mark } } : { strip: [SWITCHED_AGENT_KEY] }) })
    .where(and(
      eq(sessionSandboxes.sessionId, sessionId),
      mark?.loaded ? exists(db.select({ one: sql`1` }).from(projectSessions).where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.agentName, mark.name)))) : undefined,
    ));
}

/** Does the box run the agent its session now names? A project with no compiled config has nothing to load. */
function agentLoaded(result: SessionReloadResult): boolean {
  if (result.applied) return result.runtime_reload !== 'kept-old';
  return result.reason === 'already current' || result.reason === 'no compiled agent config';
}

/** The box runs a turn, or may: it kept its config, and it is asked again when it is idle. The last reason is the box's own (kortixd `config-release.ts`). */
const boxWasBusy = ({ reason }: SessionReloadResult) =>
  reason === 'session is mid-turn' || reason === 'could not confirm the session is idle' || !!reason?.startsWith('a turn is running');

/**
 * Load `agent`, the one the session saves now, into its running box. A box that does not take the newest config but
 * holds the agent in the one it has runs it all the same: a config that is broken elsewhere never stops a session.
 */
async function loadIntoBox(target: Parameters<typeof reloadSessionConfig>[0], agent: string): Promise<{ loaded: boolean; result: SessionReloadResult }> {
  const result = await reloadSessionConfig({ ...target, refreshRepo: false });
  const loaded = agentLoaded(result) || (!boxWasBusy(result) && !!(await readRuntimeAgentNames(target.sessionId, null).catch(() => null))?.includes(agent));
  if (loaded) await markBox(target.sessionId, { name: agent, loaded: true });
  return { loaded, result };
}

/**
 * The proxy asks this before it forwards a turn to a box that has not loaded the agent its session was switched to, so
 * no message runs on the agent the box had before. Null: the box runs the session's agent now. Else why the turn must
 * not run; `retry`: the box may still take the agent, else it refused the config.
 */
export async function loadSwitchedAgent(sessionId: string, agent: string | null): Promise<{ error: string; retry: boolean } | null> {
  const target = await loadConvergenceTarget(sessionId);
  if (!agent || !target) return { error: 'This session no longer exists.', retry: false };
  // The turn names `agent`. A switch that still runs may take it back, and a config that drops it re-points the session.
  const moving = async () => {
    const [session] = await db.select({ agentName: projectSessions.agentName, metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
    return session?.agentName !== agent || agentSwitchInProgress(session.metadata);
  };
  const again = { error: 'This session is switching its agent. Try again in a moment.', retry: true };
  if (await moving()) return again;
  const { loaded, result } = await loadIntoBox(target, agent);
  if (loaded) return (await moving()) ? again : null;
  const refusedByBox = result.runtime_reload === 'kept-old' || result.release_outcome === 'quarantined';
  return { error: `This session could not load the agent it was switched to: ${result.reason ?? 'the runtime kept its config'}.`, retry: !refusedByBox };
}

export async function switchSessionAgentInPlace(input: {
  loaded: { row: SwitchProject; userId: string };
  visible: { row: SwitchSession; canManageLifecycle: boolean };
  projectId: string;
  sessionId: string;
  to: string;
  /** The idempotency key of the prompt that asks for the switch. */
  promptKey?: string;
  /** Throws the 403 the caller can act on when the caller may not run `to`. */
  assertCallerMayRun: (agentName: string) => Promise<unknown>;
}): Promise<SessionAgentSwitched | SessionAgentSwitchRefused> {
  const { loaded, visible, projectId, sessionId } = input;
  const to = input.to.trim();
  if (!to) return refused(400, 'AGENT_NAME_REQUIRED', 'agent_name is required');
  // A switch restarts the runtime under the owner's work, as a reload does.
  if (!mayChangeSessionModel(visible)) {
    return refused(403, 'SESSION_AGENT_FORBIDDEN', 'Only the session owner or a workspace manager can switch this session agent');
  }
  const from = visible.row.agentName;
  if (to === from && !agentSwitchInProgress(visible.row.metadata)) {
    return { ok: true, agent_name: to, previous_agent: from, applied_live: false, detail: 'The session already runs this agent.' };
  }
  // `path_access` on (OQ2, AD32): the box holds its agent's view of the config; another agent runs in a new session.
  const viewRefusal = await viewAgentSwitchRefusal(loaded.row, from, to, 'store');
  if (viewRefusal) return refused(409, viewRefusal.code, viewRefusal.error);
  if (!(await agentLaunchableInProject(projectId, to))) {
    return refused(400, 'AGENT_NOT_DECLARED', `This workspace has no agent '${to}' that is turned on.`);
  }
  // The caller may run it (throws the 403 it can act on), and so may the
  // owner: a manager must not move someone's session onto an agent they may not run.
  await input.assertCallerMayRun(to);
  const subject = { projectId, accountId: loaded.row.accountId, sessionId, ownerUserId: visible.row.createdBy ?? null };
  if (!(await ownerMayUseAgent(subject, to))) {
    return refused(403, 'AGENT_NOT_AUTHORIZED', `The session owner may not run the agent '${to}'.`);
  }

  // A runtime swap ends a running turn, and a prompt already accepted must run
  // on the agent it was accepted under: refuse before the row moves.
  const state = await readSandboxConfigState({ sessionId, includeTurnState: true });
  if (state.reachable && state.turnInFlight !== false) {
    return refused(409, 'SESSION_BUSY', 'This session is working. Switch the agent when it is idle, or stop it first.');
  }
  let claim: Awaited<ReturnType<typeof claimSwitch>>;
  try {
    claim = await claimSwitch({ sessionId, from, to, live: state.reachable, promptKey: input.promptKey });
  } catch (error) {
    if (!(error instanceof SessionAgentMoved)) throw error;
    return refused(409, 'SESSION_BUSY', 'This session is switching its agent. Try again in a moment.');
  }
  if (claim.outcome === 'already') return { ok: true, agent_name: to, previous_agent: from, applied_live: false };
  if (claim.outcome === 'waiting') {
    return refused(409, 'SESSION_BUSY', 'A message is waiting to run in this session. Switch the agent after it runs.');
  }
  if (claim.outcome === 'silent') {
    return refused(409, 'SESSION_BUSY', 'This session is starting or does not answer right now. Switch the agent when it answers.');
  }
  if (claim.outcome === 'changed') {
    return refused(409, 'AGENT_CHANGED', 'The session agent changed meanwhile. Read the session and try again.');
  }
  await noteAgentSwitched(subject, from, to, loaded.userId);
  const { switchId, markBefore } = claim;
  if (!switchId) {
    return { ok: true, agent_name: to, previous_agent: from, applied_live: false, detail: 'The session starts with this agent next time.' };
  }

  const load = (agent: string) => loadIntoBox({
    projectId,
    accountId: loaded.row.accountId,
    sessionId,
    repoUrl: loaded.row.repoUrl,
    defaultBranch: loaded.row.defaultBranch,
    manifestPath: loaded.row.manifestPath,
    baseRef: visible.row.baseRef ?? loaded.row.defaultBranch,
    projectMetadata: loaded.row.metadata,
  }, agent);
  const putBack = async (boxMayHaveMoved: boolean) => {
    if (!(await restoreAgent(sessionId, switchId, to, from))) return;
    await noteAgentSwitched(subject, to, from, loaded.userId);
    if (!boxMayHaveMoved) return markBox(sessionId, markBefore);
    // A box that did not answer may have loaded the new agent after all: it stays marked until it loaded the old one.
    await markBox(sessionId, { name: from, loaded: false });
    await load(from).catch((error) =>
      logger.warn('[sessions] the box did not confirm its agent after a refused switch', { session_id: sessionId, error: errorMessage(error) }),
    );
  };
  const stopKeeping = keepAgentSwitch(sessionId, switchId);
  try {
    const { loaded: taken, result } = await load(to);
    if (taken) {
      return { ok: true, agent_name: to, previous_agent: from, applied_live: true, detail: reloadDetail(result) };
    }
    if (boxWasBusy(result)) {
      await putBack(false);
      return refused(409, 'SESSION_BUSY', 'This session started working. Switch the agent when it is idle.');
    }
    await putBack(true);
    return refused(409, 'AGENT_NOT_LOADED', `This session could not load the agent '${to}' and keeps its agent: ${result.reason ?? 'the runtime kept its config'}.`);
  } catch (error) {
    await putBack(true);
    throw error;
  } finally {
    stopKeeping();
    await settleAgentSwitch(sessionId, switchId);
  }
}

/**
 * The same switch for a person acting outside an HTTP request (Slack's "Switch
 * agent" in a thread): their own session visibility, lifecycle rights and agent
 * grants. The caller has checked the session-stop capability for `actor`.
 * Null when the person cannot see the session.
 */
export async function switchSessionAgentAs(input: {
  actor: Actor;
  projectId: string;
  sessionId: string;
  to: string;
}): Promise<SessionAgentSwitched | SessionAgentSwitchRefused | null> {
  const { actor, projectId, sessionId } = input;
  const row = await loadProjectRow(projectId);
  if (!row) return null;
  const loaded = { row, userId: actor.userId, actor };
  const visible = await loadVisibleSession(loaded, sessionId, null, null);
  if (!visible || sessionIsTombstoned(visible.row)) return null;
  try {
    return await switchSessionAgentInPlace({
      loaded,
      visible,
      projectId,
      sessionId,
      to: input.to,
      assertCallerMayRun: (agent) =>
        resolveAndAuthorizeAgentAs(actor, undefined, loaded, projectId, agent, null, PROJECT_ACTIONS.PROJECT_SESSION_START, visible.row.spaceId, sessionId),
    });
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) return refused(403, 'agent_not_accessible', error.message);
    throw error;
  }
}
