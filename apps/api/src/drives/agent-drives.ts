// The agents a person may use, for shared Drives (`shared_drives`): a Drive
// added to one of them reaches the person. Who may use an agent is IAM
// (`filterAccessibleObjects`, closed by default).

import { eq } from 'drizzle-orm';
import type { Actor } from '../iam/actor';
import { filterAccessibleObjects } from '../iam/authorize';
import { configPrincipalKindOf } from '../iam/path-access';
import { logger } from '../lib/logger';
import { grantsByAgent, loadProjectAgents } from '../projects/surface';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';

type LoadedAgents = Awaited<ReturnType<typeof loadProjectAgents>>;

/** The project's agents as its manifest declares them. Null for no project and for an unreadable manifest. */
async function declaredAgents(projectId: string): Promise<LoadedAgents | null> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return null;
  try {
    return await loadProjectAgents(row, { rethrowReadErrors: true });
  } catch (err) {
    logger.warn('[drives] agent manifest unreadable; no shared Drive reaches a person through an agent', {
      projectId,
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    });
    return null;
  }
}

const enabledNames = (loaded: LoadedAgents | null): string[] => (loaded?.specs ?? []).filter((s) => s.enabled).map((s) => s.name);

/**
 * The project's enabled agents. An unreadable
 * manifest lists none (fails closed: no shared Drive reaches anyone).
 */
export async function projectDriveAgents(projectId: string): Promise<string[]> {
  return enabledNames(await declaredAgents(projectId));
}

/**
 * The project's enabled primary agents (`primary: true`, "Show in sidebar"):
 * the agents that have their own folder (Bots, `kortix_v2_ux`). The roster is
 * kept per manifest commit (`memoByCommit`): a mount plan reads it on every
 * boot and every mount pass. An unreadable manifest lists none (fails closed:
 * no agent folder mounts or reaches anyone).
 */
export async function projectPrimaryAgents(projectId: string): Promise<Set<string>> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return new Set();
  try {
    const { specs } = await loadProjectAgents(row, { rethrowReadErrors: true, memoByCommit: true });
    return new Set(specs.filter((s) => s.enabled && s.primary).map((s) => s.name));
  } catch (err) {
    logger.warn('[drives] agent manifest unreadable; no agent folder mounts', {
      projectId,
      error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
    });
    return new Set();
  }
}

/**
 * The project's agents `actor` may use. `person` (decision AD83, `path_access`
 * on: a person reads what each agent they may use reads): only a person's
 * ({@link actsAsPerson}; a service-account or agent key, or a token that
 * carries an agent grant, acts for its agent and uses none), and only the
 * agents whose own rules read Files with no person behind them
 * ({@link agentsReadingFiles}).
 */
export async function usableDriveAgents(actor: Actor | null, projectId: string, opts: { person?: boolean } = {}): Promise<string[]> {
  if (!actor) return [];
  if (opts.person && !(await actsAsPerson(actor))) return [];
  const loaded = await declaredAgents(projectId);
  const usable = await filterAccessibleObjects(actor, projectId, 'agent', enabledNames(loaded));
  return opts.person && loaded ? agentsReadingFiles(projectId, loaded, usable) : usable;
}

/**
 * Of `agents`, the ones `actor` may write: the right to write agents
 * (`mayWrite`), on the agents they may run. An agent whose grants leave the
 * actor out is hidden from them, whatever they may edit elsewhere.
 */
export async function writableDriveAgents(actor: Actor | null, projectId: string, agents: readonly string[], mayWrite: () => Promise<boolean>): Promise<string[]> {
  if (!actor || agents.length === 0 || !(await mayWrite())) return [];
  return filterAccessibleObjects(actor, projectId, 'agent', [...agents]);
}

/**
 * A person's own credential: a JWT, or a personal token whose row carries no
 * session and no agent grant (iam/path-access.ts `configPrincipalKindOf`,
 * the config reads' test). A key or a token of an agent acts for that agent.
 */
async function actsAsPerson(actor: Actor): Promise<boolean> {
  if (actor.credential.kind !== 'jwt' && actor.credential.kind !== 'pat') return false;
  return (await configPrincipalKindOf(actor)) === 'person';
}

/**
 * Of `names`, the agents whose rules (their list, their rule set, the
 * workspace's rules) run a Files read with no one to approve
 * (iam/agent-rules-ahead.ts: Ask and Block both read nothing). `loaded`: the
 * manifest `names` came from.
 */
async function agentsReadingFiles(projectId: string, loaded: LoadedAgents, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const grants = grantsByAgent(loaded);
  const { DRIVE_FILE_READ, agentOperationsRunAhead } = await import('../iam/agent-rules-ahead');
  // One read of the rules for every agent, never three statements per agent.
  const granted = names.flatMap((name) => {
    const grant = grants.get(name);
    return grant ? [{ agentName: name, grant }] : [];
  });
  const runs = await agentOperationsRunAhead({ projectId, agents: granted, operation: DRIVE_FILE_READ });
  const reading = new Set(granted.filter((_, i) => runs[i]).map(({ agentName }) => agentName));
  return names.filter((name) => reading.has(name));
}
