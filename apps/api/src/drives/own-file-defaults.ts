// A person's saved file scope per agent (Drive-style Access Plan A5.5,
// decisions AD25, AD84): what a new session of the agent sees of the person's
// own folder when its create names no `file_scope`. One row per (workspace,
// person, agent) in `kortix.agent_file_defaults`; only the person reads and
// writes it. A stored `paths` of NULL is the whole folder, `[]` none of it.
// With no row the rule decides (`ruleFileScope`, AD84): none of the person's
// files, except My Kortix, which acts as its person and sees all of them. A
// session copies the default when it is created (`resolveSessionFileScope`),
// so a later edit never touches a running session. A member who leaves or is
// removed loses their rows in the account's workspaces
// (`deleteMemberFileDefaults`, called by offboarding).

import { isMyKortixAgentName } from '@kortix/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentFileDefaults, projectSessions, workspaceEvents } from '@kortix/db';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { type StoredFileScope, fileScopeMetadata, normalizeFileScope, sessionFileScope, sessionGoalFolder, withGoalFolder, withinScope } from './own-files';

export interface AgentFileDefault {
  /** The saved scope: paths relative to the person's folder, `[]` none of it, null the whole folder. */
  paths: string[] | null;
  updatedAt: Date;
}

/**
 * The scope a session of `agentName` gets when nothing chose one: no request
 * choice, no saved default, no calling session (AD84). My Kortix acts as its
 * person: the whole folder (null). Every other agent, and a create that names
 * no agent yet: the agent's view only, none of the person's files.
 * `projects/lib/session-create.ts` gives the whole folder back when an
 * unnamed agent resolves to My Kortix (`dropAgentViewForMyKortix`).
 */
export function ruleFileScope(agentName: string | null): StoredFileScope | null {
  return isMyKortixAgentName(agentName) ? null : fileScopeMetadata([], 'agent_view');
}

/** The person's saved default for `agentName`, or null when they saved none (the rule decides, `ruleFileScope`). */
export async function readAgentFileDefault(projectId: string, userId: string, agentName: string): Promise<AgentFileDefault | null> {
  const [row] = await db
    .select({ paths: agentFileDefaults.paths, updatedAt: agentFileDefaults.updatedAt })
    .from(agentFileDefaults)
    .where(and(eq(agentFileDefaults.projectId, projectId), eq(agentFileDefaults.userId, userId), eq(agentFileDefaults.agentName, agentName)))
    .limit(1);
  if (!row) return null;
  // A stored null is the whole folder, as the person saved it.
  if (row.paths === null) return { paths: null, updatedAt: row.updatedAt };
  // Stored normalized; read it the same way, so a row written by hand never widens a session.
  const normalized = normalizeFileScope(Array.isArray(row.paths) ? row.paths.filter((p): p is string => typeof p === 'string') : []);
  return { paths: 'paths' in normalized ? normalized.paths : [], updatedAt: row.updatedAt };
}

/** Save the person's default: `paths` normalized already, or null for the whole folder (AD84: a saved choice, not a removal). */
export async function writeAgentFileDefault(projectId: string, userId: string, agentName: string, paths: string[] | null): Promise<AgentFileDefault> {
  const [row] = await db
    .insert(agentFileDefaults)
    .values({ projectId, userId, agentName, paths })
    .onConflictDoUpdate({
      target: [agentFileDefaults.projectId, agentFileDefaults.userId, agentFileDefaults.agentName],
      set: { paths, updatedAt: sql`now()` },
    })
    .returning({ paths: agentFileDefaults.paths, updatedAt: agentFileDefaults.updatedAt });
  return { paths: row!.paths, updatedAt: row!.updatedAt };
}

/**
 * Offboarding (accounts/core/offboard-member.ts): the person's saved defaults
 * in every workspace of `accountId` go. A re-invited member starts with none.
 */
export async function deleteMemberFileDefaults(accountId: string, userId: string): Promise<void> {
  const accountWorkspaces = db.select({ id: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, accountId));
  await db.delete(agentFileDefaults).where(and(eq(agentFileDefaults.userId, userId), inArray(agentFileDefaults.projectId, accountWorkspaces)));
}

/**
 * What a session's credential reaches of its person's folder besides Memory:
 * its stored file scope (`sessionFileScope`), with its goal's folder for a
 * session of one goal (`withGoalFolder`). Null for the whole folder, or for no
 * such session.
 */
export async function fileScopeOfSession(sessionId: string): Promise<string[] | null> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row ? fileScopeOfMetadata(row.metadata) : null;
}

/** {@link fileScopeOfSession} for a session whose metadata is read already. */
export function fileScopeOfMetadata(metadata: unknown): string[] | null {
  const paths = sessionFileScope(metadata);
  return paths ? withGoalFolder(paths, sessionGoalFolder(metadata)) : null;
}

/**
 * The part of its person's files a calling session passes on: its own picks,
 * null for the whole folder, or none (`[]`, the memory folder only) when the
 * session no longer exists, so a lost caller never widens a session. A goal
 * session's goal folder is not passed on (`withGoalFolder`).
 */
export async function callerFileScope(sessionId: string): Promise<string[] | null> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row ? sessionFileScope(row.metadata) : [];
}

/**
 * The sessions a new session's file scope is cut to (AD25): it never sees
 * more of its person's files than any of them.
 */
export interface FileScopeCallers {
  /** The sessions its creator names: its parent, or the session that asked for it. One that no longer exists passes on none. */
  named: string[];
  /**
   * The session the request's own credential is bound to
   * (lib/request-context.ts `requestCredentialSessionId`), whatever the
   * creator names: a cut only when it is a session of this workspace.
   */
  credential: string | null;
  /** The workspace event that caused the create (a trigger run's): the session that emitted it counts as a named one. */
  causeEventId: string | null;
}

/** The session that emitted a workspace event (its actor), or null when no session did. */
async function eventSessionActor(projectId: string, eventId: string): Promise<string | null> {
  const [row] = await db
    .select({ actorType: workspaceEvents.actorType, actorId: workspaceEvents.actorId })
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.eventId, eventId)))
    .limit(1);
  return row?.actorType === 'session' && row.actorId ? row.actorId : null;
}

/** What each caller passes on (`callerFileScope`); a caller with the whole folder cuts nothing and is left out. */
async function callerCuts(projectId: string, callers: FileScopeCallers): Promise<string[][]> {
  const named = new Set(callers.named);
  const emitter = callers.causeEventId ? await eventSessionActor(projectId, callers.causeEventId) : null;
  if (emitter) named.add(emitter);
  const cuts: string[][] = [];
  for (const sessionId of named) {
    const scope = await callerFileScope(sessionId);
    if (scope) cuts.push(scope);
  }
  if (callers.credential && !named.has(callers.credential)) {
    const [row] = await db
      .select({ metadata: projectSessions.metadata })
      .from(projectSessions)
      .where(and(eq(projectSessions.sessionId, callers.credential), eq(projectSessions.projectId, projectId)))
      .limit(1);
    const scope = row ? sessionFileScope(row.metadata) : null;
    if (scope) cuts.push(scope);
  }
  return cuts;
}

/** Why a create's `file_scope` is refused. */
export type FileScopeRefusal = { status: 400; code: 'file_scope_unavailable' | 'invalid_file_scope'; error: string };

/**
 * The file scope a new session stores in its metadata
 * (`FILE_SCOPE_METADATA_KEY`), from the create's `file_scope`:
 *
 * - `path_access` off: none is stored. A list is refused (400
 *   `file_scope_unavailable`); `null` or the field absent changes nothing and
 *   reads nothing, so the create runs the SQL it ran before (`--all-files`
 *   works in every workspace).
 * - a list: those paths (normalized; a path with `..` → 400 `invalid_file_scope`).
 * - `null`: nothing stored, the whole folder.
 * - absent: the calling sessions' scope (a session started from inside
 *   another), else the person's saved default for the agent, else the rule
 *   (`ruleFileScope`, AD84): none of the person's files (`agent_view`), the
 *   whole folder for My Kortix.
 *
 * A session started from inside another never sees more of the person's
 * files than any of its `callers` (`FileScopeCallers`: the sessions its
 * creator names, the session the request's credential is bound to, the
 * session that emitted the event that caused it): its scope is cut to each
 * (`withinScope`); a named caller that no longer exists passes on none. Every
 * creator reaches this through `projects/session-lifecycle/file-scope.ts`.
 * `agentName` null (the create names no agent and none was picked yet): no
 * saved default applies; the rule stores `agent_view`, which the create drops
 * when the agent it resolves is My Kortix.
 */
export async function resolveSessionFileScope(input: {
  pathAccess: boolean;
  projectId: string;
  userId: string;
  agentName: string | null;
  requested: readonly string[] | null | undefined;
  callers: FileScopeCallers;
}): Promise<{ scope: StoredFileScope | null } | { refused: FileScopeRefusal }> {
  const { requested } = input;
  if (!input.pathAccess) {
    if (requested === undefined || requested === null) return { scope: null };
    return {
      refused: {
        status: 400,
        code: 'file_scope_unavailable',
        error: 'Choosing which of your files a session sees needs Drive-style access, which is off in this workspace. Start the session without file_scope.',
      },
    };
  }
  let wanted: StoredFileScope | null = null;
  if (Array.isArray(requested)) {
    const normalized = normalizeFileScope(requested);
    if ('invalid' in normalized) {
      return { refused: { status: 400, code: 'invalid_file_scope', error: `file_scope holds a path that is not inside your folder: ${JSON.stringify(normalized.invalid)}` } };
    }
    wanted = fileScopeMetadata(normalized.paths, 'session');
  }
  const cuts = await callerCuts(input.projectId, input.callers);
  if (requested === undefined && !cuts.length) {
    const saved = input.agentName ? await readAgentFileDefault(input.projectId, input.userId, input.agentName) : null;
    // AD84: a saved default as saved (null: the whole folder); none saved: the rule.
    wanted = saved ? (saved.paths === null ? null : fileScopeMetadata(saved.paths, 'default')) : ruleFileScope(input.agentName);
  }
  if (!cuts.length) return { scope: wanted };
  let paths: string[] | null = wanted?.paths ?? null;
  for (const cut of cuts) paths = withinScope(paths, cut);
  return { scope: fileScopeMetadata(paths ?? [], wanted?.from ?? 'parent') };
}
