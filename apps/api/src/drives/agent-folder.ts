/**
 * Agents' own folders (Bots v1, flag `kortix_v2_ux`): the database side of
 * `/Agents/<agent>`, mounted read-write at /drives/agent. The decisions are
 * pure and live in ./folders.ts (`agentFolderOwner`, `agentFolderGrants`).
 *
 * - A session mounts the folder of the nearest primary agent on its spawn
 *   chain (its own agent first; a Bot chat session runs its Bot), else of
 *   its Bot chat's agent,
 *   unless that agent's switch (`agent_profiles.drive_enabled`) is off, or
 *   the session's person may no longer run that agent (asked on every
 *   resolve, so a grant taken away closes the folder at the next request and
 *   the next mount reconcile).
 * - A person reads the folder of each primary agent they may run, and writes
 *   it when they own the agent (Personal Bot) or may write agents.
 *
 * Every function here runs only with `kortix_v2_ux` on; the callers check it, so
 * with the flag off none of these queries runs.
 */
import { schema } from '@kortix/db';
import { WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { actorForUser } from '../iam/actor';
import { filterAccessibleObjects } from '../iam/authorize';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { projectPrimaryAgents } from './agent-drives';
import { driveStateOf, workspaceFolderOf } from './project-folder';
import { AGENTS_DIR, FOLDER_MARKER, agentFolder, agentFolderEligible, agentFolderGrants, agentFolderOwner, isAgentFolder, MEMORY_DIR_NAME } from './folders';
import { DriveStorageError, type DriveVolume, driveStorageAvailable, listVolumeFilesPage, type VolumeEntry, writeVolumeFile } from './volumes';

/**
 * The folder agent `slug` keeps its memory in: the one its turns list and its
 * sessions write. `memory_v2` moves it into workspace memory (the `agent`
 * store, memory/store-access.ts); before that it is `Memory/` in the agent's own folder,
 * mounted at /drives/agent.
 */
export function agentMemoryRoot(metadata: unknown, slug: string): string {
  return resolveFeatureFlag(metadata, 'memory_v2')
    ? `${workspaceFolderOf(driveStateOf(metadata)).memory}/agents/${slug}`
    : `${agentFolder(slug)}/${MEMORY_DIR_NAME}`;
}

/** The same bound as the Bot v0 spawn-chain walk (projects/lib/bots/memory.ts `sessionBot`). */
const MAX_CHAIN_DEPTH = 20;

interface ChainRow {
  depth: number;
  agent_name: string | null;
  chat_agent: string | null;
  account_id: string;
  created_by: string | null;
}

/**
 * The session and its server-written ancestors, nearest first, with each
 * one's agent and, when the platform made it part of a Bot chat (the chat's
 * current session, or a run of the chat: `agent_chat_runs`), that chat's
 * agent. Only the server-written spawn edge is followed: `parent_session_id`
 * is client-settable, `metadata.spawned_by_session` is not (the rule
 * `sessionBot` and connectors/db-deps-principal.ts follow).
 */
async function sessionChain(projectId: string, sessionId: string): Promise<ChainRow[]> {
  return (await db.execute(sql`
    WITH RECURSIVE chain AS (
      SELECT session_id, parent_session_id, project_id, metadata, agent_name, account_id, created_by, 0 AS depth
        FROM kortix.project_sessions WHERE session_id = ${sessionId} AND project_id = ${projectId}
      UNION ALL
      SELECT p.session_id, p.parent_session_id, p.project_id, p.metadata, p.agent_name, p.account_id, p.created_by, c.depth + 1
        FROM kortix.project_sessions p JOIN chain c ON p.session_id = c.parent_session_id
       WHERE c.depth < ${MAX_CHAIN_DEPTH} AND p.project_id = c.project_id
         AND c.metadata ->> 'spawned_by_session' = c.parent_session_id
    )
    SELECT c.depth, c.agent_name, c.account_id, c.created_by,
           COALESCE(
             -- A channel's run names its own agent; a 1:1 runs the chat's.
             (SELECT COALESCE(ch.agent_name, r.agent_name) FROM kortix.agent_chat_runs r JOIN kortix.agent_chats ch ON ch.chat_id = r.chat_id
               WHERE r.session_id = c.session_id AND ch.project_id = c.project_id LIMIT 1),
             (SELECT ch.agent_name FROM kortix.agent_chats ch
               WHERE ch.current_session_id = c.session_id AND ch.project_id = c.project_id LIMIT 1)
           ) AS chat_agent
      FROM chain c
     ORDER BY c.depth
  `)) as unknown as ChainRow[];
}

/** Of `agentNames`, the ones whose own folder is switched off (`drive_enabled = false`). A missing row is on. */
async function agentsWithDriveOff(projectId: string, agentNames: readonly string[]): Promise<Set<string>> {
  if (agentNames.length === 0) return new Set();
  const rows = await db
    .select({ agentName: schema.agentProfiles.agentName })
    .from(schema.agentProfiles)
    .where(
      and(
        eq(schema.agentProfiles.projectId, projectId),
        inArray(schema.agentProfiles.agentName, [...agentNames]),
        eq(schema.agentProfiles.driveEnabled, false),
      ),
    );
  return new Set(rows.map((row) => row.agentName));
}

/**
 * The agent folder a session mounts at /drives/agent (`agentFolderOwner`), or
 * null. The caller checks `kortix_v2_ux`. An unknown session mounts none. The
 * session's person (`created_by`) must still be able to run the agent now:
 * both the mount plan and a session token's Drive grant read this answer.
 */
export async function sessionAgentFolder(projectId: string, sessionId: string): Promise<string | null> {
  const chain = await sessionChain(projectId, sessionId);
  if (chain.length === 0) return null;
  const lineAgents = chain.map((row) => row.agent_name).filter((name): name is string => !!name);
  const chatAgent = chain.find((row) => row.chat_agent)?.chat_agent ?? null;
  const primary = await projectPrimaryAgents(projectId);
  // The same order as `agentFolderOwner`: the nearest eligible agent on the chain, then the chat's.
  const candidate = lineAgents.find((name) => agentFolderEligible(name, primary)) ?? chatAgent ?? null;
  if (!candidate) return null;
  const owner = agentFolderOwner({ lineAgents, chatAgent, primary, driveOff: await agentsWithDriveOff(projectId, [candidate]) });
  if (!owner) return null;
  const person = chain[0]!.created_by;
  if (person && !(await personMayRunAgent(projectId, chain[0]!.account_id, person, owner))) return null;
  return agentFolder(owner);
}

/** The agent gate a session create asks (`filterAccessibleObjects` on object `agent`), for a person now. */
async function personMayRunAgent(projectId: string, accountId: string, userId: string, agentName: string): Promise<boolean> {
  return (await filterAccessibleObjects(actorForUser(userId, accountId), projectId, 'agent', [agentName])).length > 0;
}

/**
 * The folder a new root session of `agentName` mounts at /drives/agent (the
 * agent page's mount plan), or null. The caller checks `kortix_v2_ux`.
 */
export async function agentOwnFolder(projectId: string, agentName: string): Promise<string | null> {
  const primary = await projectPrimaryAgents(projectId);
  if (!agentFolderEligible(agentName, primary)) return null;
  const owner = agentFolderOwner({ lineAgents: [agentName], chatAgent: null, primary, driveOff: await agentsWithDriveOff(projectId, [agentName]) });
  return owner ? agentFolder(owner) : null;
}

/**
 * A person's computed grants on agents' own folders (`agentFolderGrants`).
 * The caller checks `kortix_v2_ux` and leaves admins out (they manage every
 * folder). `usable` and `writable` are asked only when the project has
 * a primary agent.
 */
export async function agentFolderGrantsFor(input: {
  projectId: string;
  userId: string;
  usable: () => Promise<readonly string[]>;
  /** Of `agents`, the ones the person may write ({@link writableDriveAgents}). */
  writable: (agents: readonly string[]) => Promise<readonly string[]>;
}): Promise<Array<{ path: string; level: 'read' | 'write' }>> {
  const primary = await projectPrimaryAgents(input.projectId);
  const eligible = [...primary].filter((name) => agentFolderEligible(name, primary));
  if (eligible.length === 0) return [];
  const [usable, writable, rows] = await Promise.all([
    input.usable(),
    input.writable(eligible),
    db
      .select({ agentName: schema.agentProfiles.agentName, ownerUserId: schema.agentProfiles.ownerUserId })
      .from(schema.agentProfiles)
      .where(and(eq(schema.agentProfiles.projectId, input.projectId), inArray(schema.agentProfiles.agentName, eligible))),
  ]);
  return agentFolderGrants({
    userId: input.userId,
    primary,
    usable: new Set(usable),
    writable: new Set(writable),
    owners: new Map(rows.map((row) => [row.agentName, row.ownerUserId])),
  });
}

/**
 * Make the folder exist on the volume (an empty `.keep`, as the Drive's
 * create-folder route writes), so Files lists it before the agent writes
 * anything. Best effort: an existing marker or a storage error changes
 * nothing for the mount. Asked once per folder and process.
 */
export async function ensureAgentFolderMade(volume: DriveVolume, path: string): Promise<void> {
  if (!isAgentFolder(path) && path !== WORKSPACE_MEMORY_FOLDER_DIR) return;
  const key = `${volume.name}\u0000${path}`;
  if (madeFolders.has(key)) return;
  madeFolders.add(key);
  if (madeFolders.size > MADE_FOLDERS_MAX) madeFolders.delete(madeFolders.values().next().value!);
  try {
    await writeVolumeFile(volume, `${path}/${FOLDER_MARKER}`, new Uint8Array(), { overwrite: false });
  } catch (err) {
    // Already there (the usual answer after the first boot), or storage is busy: the mount creates the
    // folder anyway, and the next process asks again.
    logger.debug('[drives] agent folder marker not written', { path, error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) });
  }
}

const MADE_FOLDERS_MAX = 10_000;
// replica-local: folders this process already asked the volume to make; a miss only costs one more write.
const madeFolders = new Set<string>();

/**
 * Bring every running session of the project in line after an agent's folder
 * switch (`agent_profiles.drive_enabled`) changed: a box attaches or detaches
 * /drives/agent at once instead of at its next boot. Call it after the
 * profile write commits. Answers how many sessions are not in line yet
 * (`enforceProjectMounts`). A project with no Files answers 0.
 */
export async function onAgentDriveSwitch(projectId: string, agentName: string): Promise<number> {
  const { enforceProjectMounts, findProjectDrive } = await import('./service');
  const drive = await findProjectDrive(projectId);
  if (!drive) return 0;
  const pending = await enforceProjectMounts(drive);
  logger.info('[drives] agent folder switch followed', { projectId, agentName, pending });
  return pending;
}

/**
 * Follow a change of the grants on agent `agentName` (the agent share dialog,
 * the Access dialog, a Bot's visibility): with `kortix_v2_ux` on and a primary
 * agent, running sessions attach or detach /drives/agent now
 * (`onAgentDriveSwitch`), so a person whose grant was taken away loses the
 * folder in the boxes already running. Never throws: a grant write never fails
 * on it. Answers how many sessions are not in line yet (0 when nothing ran).
 */
export async function onAgentGrantChange(projectId: string | null | undefined, agentName: string | null | undefined): Promise<number> {
  if (!projectId || !agentName) return 0;
  try {
    const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
    if (!row || !resolveFeatureFlag(row.metadata, 'kortix_v2_ux')) return 0;
    if (!agentFolderEligible(agentName, await projectPrimaryAgents(projectId))) return 0;
    return await onAgentDriveSwitch(projectId, agentName);
  } catch (err) {
    logger.warn('[drives] agent grant change not followed; mounts follow at the next reconcile', {
      projectId,
      agentName,
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    });
    return 0;
  }
}

/**
 * The names of the agent folders on the project's Drive (`/Agents/<name>`),
 * lowercase: a fresh non-recursive listing of `/Agents`, every page (not the
 * shared 10 s folder-listing memo: a slug picked from it could take a folder
 * made since). Read only. No Drive, no volume yet, no storage
 * configured, or no `/Agents` folder: none. Throws on any other storage error.
 */
export async function agentFolderNamesOnDrive(projectId: string): Promise<Set<string>> {
  if (!driveStorageAvailable()) return new Set();
  const { findProjectDrive, readDriveVolume } = await import('./service');
  const drive = await findProjectDrive(projectId);
  if (!drive) return new Set();
  try {
    const entries = await readDriveVolume(drive, (volume) => listAgentsDirFresh(volume), () => []);
    return new Set(entries.filter((entry) => entry.type === 'dir').map((entry) => entry.path.slice(entry.path.lastIndexOf('/') + 1).toLowerCase()));
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return new Set();
    throw err;
  }
}

/** Every entry of `/Agents`, read now, page by page. Throws on a storage error. */
async function listAgentsDirFresh(volume: DriveVolume): Promise<VolumeEntry[]> {
  const entries: VolumeEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await listVolumeFilesPage(volume, AGENTS_DIR, { recursive: false, ...(cursor ? { cursor } : {}) });
    entries.push(...page.entries);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return entries;
}
