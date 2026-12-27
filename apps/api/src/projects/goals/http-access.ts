/** Who may read a goal, from a request: the goal routes, and the Agent page's goal tabs (projects/routes/bots.ts). */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { folderAccessAtLeast } from '../../drives/folders';
import { agentGrantWithoutSession } from '../../drives/caller-grants';
import { accessAt, getDrive, groupIdsOf, listFolderGrants } from '../../drives/service';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { actorFor } from '../../middleware/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import type { AppEnv } from '../../types';
import { loadProjectForUser } from '../lib/access';
import { type GoalActor, isGoalManager } from './rules';
import type { GoalRow } from './store';

export async function isProjectAdmin(c: Context<AppEnv>, projectId: string): Promise<boolean> {
  try {
    return Boolean(await loadProjectForUser(c, projectId, 'write'));
  } catch (err) {
    if (err instanceof HTTPException && (err.status === 403 || err.status === 404)) return false;
    throw err;
  }
}

/** May this caller read the goal? A session: it is or was its owner or verifier. A person: a manager, or read access to its folder in Files. */
export async function mayReadGoal(goal: GoalRow, actor: GoalActor, folderReader: (goal: GoalRow) => Promise<boolean>): Promise<boolean> {
  if (actor.kind === 'session') return goal.sessions.some((s) => s.id === actor.sessionId);
  if (actor.kind !== 'user') return false;
  return isGoalManager(goal, actor) || folderReader(goal);
}

/**
 * Do shares with people count for this caller's folder reads? With
 * `path_access` on, for a person; never for a session-bound credential
 * (drives/folders.ts `grantReachesSessions`, decision AD12).
 */
export function peopleGrantsFor(c: Context<AppEnv>, metadata: unknown): boolean {
  return resolveFeatureFlag(metadata, 'path_access') && !callerKortixSessionId(c);
}

/**
 * Drive ACL read of each goal's folder, with the grants read once per drive.
 * `peopleGrants` ({@link peopleGrantsFor}): a share with the person or a
 * team of theirs counts (drives/service.ts `listFolderGrants`).
 */
export function folderReaderFor(userId: string, accountId: string, peopleGrants: boolean): (goal: GoalRow) => Promise<boolean> {
  const grantsByDrive = new Map<string, Promise<Awaited<ReturnType<typeof listFolderGrants>> | null>>();
  let groups: Promise<Set<string>> | null = null;
  return async (goal) => {
    if (!grantsByDrive.has(goal.driveId)) {
      grantsByDrive.set(goal.driveId, getDrive(goal.driveId).then((d) => (d ? listFolderGrants(d, { people: peopleGrants }) : null)));
    }
    const grants = await grantsByDrive.get(goal.driveId)!;
    if (!grants) return false;
    groups ??= groupIdsOf(userId, accountId);
    // No admin reach here; `/Project` stays closed to it should one be added.
    return folderAccessAtLeast(accessAt(goal.folder, grants, { userId, groupIds: await groups, projectFolderMade: true }), 'read');
  };
}

/**
 * Which goals the person behind the request may read, for naming one (a tab):
 * the goals they manage, and those whose folder they read. A session answers
 * for the person it works for, without their admin reach. A token of an agent
 * with no session reads none, as on the goal routes. Null when goals are off in
 * the workspace.
 */
export async function namedGoalReaderOf(
  c: Context<AppEnv>,
  loaded: { userId: string; row: { projectId: string; accountId: string; metadata: unknown } },
): Promise<((goal: GoalRow) => Promise<boolean>) | null> {
  if (!resolveFeatureFlag(loaded.row.metadata, 'goals')) return null;
  const bound = callerKortixSessionId(c);
  if (await agentGrantWithoutSession((await actorFor(c, loaded.row.accountId)) ?? null, bound)) return async () => false;
  const isAdmin = !bound && (await isProjectAdmin(c, loaded.row.projectId));
  const reader = folderReaderFor(loaded.userId, loaded.row.accountId, peopleGrantsFor(c, loaded.row.metadata));
  return (goal) => mayReadGoal(goal, { kind: 'user', userId: loaded.userId, isAdmin }, reader);
}
