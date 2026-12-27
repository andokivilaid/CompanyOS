import { mayReadTriggerSession, triggerReaderPrincipal, triggerReaderSpaceKinds } from '../trigger-reader-access';
import type { TriggerReaderPrincipal } from '../trigger-reader-policy';
import {
  agentSessionStanding,
  isHumanCaller,
  isSessionTargetVisibleToCaller,
  isProjectSessionVisibleTo,
  isTriggerRunSession,
  loadSessionGrants,
  mayManageSessionSharing,
  resolveShareSubject,
  type SecretGrant,
  type SessionNarrowingContext,
  type ShareSubject,
} from '../../connectors/share';
// Straight from the engine, not the barrel (see project-access.ts): the barrel
// is replaced wholesale by `mock.module` in several route tests.
import { authorize } from '../../iam/authorize';
import { actorForUser, credentialAgentGrant, isAgentPrincipalActor, type Actor } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { agentListAllows as agentMayPerform } from '../../iam/kortix-rules';
import { accountMembersAmong } from '../../iam/membership-read';
import { hasAccountSessionOversight } from '../../iam/session-oversight';
import { sessionSharedThroughGroup } from '../../shared/session-group-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { recordAuditEvent } from '../../shared/audit';
import { db } from '../../shared/db';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ttlMemo } from '../../shared/ttl-memo';
import { foreignDmSpaceIds, myKortixPersonId } from './my-kortix-person';
import type { ProjectRow, ProjectSessionRow } from './serializers';
import { hiddenSpaceIds, spaceVisibleFor } from '../../shared/space-access';
import { privateSpaceOfSession } from './session-group-viewer';

async function loadProjectSessionRow(
  loaded: { row: ProjectRow },
  sessionId: string,
): Promise<ProjectSessionRow | null> {
  const [row] = await db
    .select()
    .from(projectSessions)
    .where(and(
      eq(projectSessions.sessionId, sessionId),
      eq(projectSessions.projectId, loaded.row.projectId),
      eq(projectSessions.accountId, loaded.row.accountId),
    ))
    .limit(1);
  return row ?? null;
}

/**
 * The project that holds `sessionId`, or null. One primary-key read; it decides
 * nothing about access: the caller still runs the project gate and
 * `loadVisibleSession` on the project it returns.
 */
export async function sessionProjectId(sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ projectId: projectSessions.projectId })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return row?.projectId ?? null;
}

// Memoized like the membership/role loaders above, and for the same reason:
// every session read now asks this question, and the answer for one principal
// is identical across a burst of parallel requests. Positive AND negative
// results are cached — a service account never becomes a human, and a human
// never becomes a service account, so neither direction can go stale.
const loadPrincipalIsServiceAccount = ttlMemo({
  ttlMs: 60_000,
  keyFn: (accountId: string, principalId: string) => `${principalId}|${accountId}`,
  loader: async (accountId: string, principalId: string): Promise<boolean> => {
    const [row] = await db
      .select({ id: serviceAccounts.serviceAccountId })
      .from(serviceAccounts)
      .where(
        and(
          eq(serviceAccounts.accountId, accountId),
          eq(serviceAccounts.serviceAccountId, principalId),
        ),
      )
      .limit(1);
    return Boolean(row);
  },
});

/** How many spawn links a session's ancestor read follows: deeper than any subagent chain (cloud-subagent.ts max depth 2). */
const MAX_SPAWN_ANCESTORS = 8;

/**
 * The sessions that spawned this one, nearest first: its spawner, the
 * spawner's spawner, and so on (`metadata.spawned_by_session`, which only a
 * box creating its own child sets, session-create.ts). A person-set
 * `parent_session_id` is not followed. A spawn link never changes, so the
 * chain is memoized like the principal lookup above.
 */
const loadSpawnAncestors = ttlMemo({
  ttlMs: 60_000,
  keyFn: (projectId: string, sessionId: string) => `${projectId}|${sessionId}`,
  loader: async (projectId: string, sessionId: string): Promise<string[]> => {
    const result = await db.execute<{ session_id: string }>(sql`
      WITH RECURSIVE chain(session_id, parent, depth) AS (
        SELECT s.session_id, s.metadata->>'spawned_by_session', 0
          FROM kortix.project_sessions s
         WHERE s.session_id = ${sessionId} AND s.project_id = ${projectId}::uuid
        UNION ALL
        SELECT s.session_id, s.metadata->>'spawned_by_session', chain.depth + 1
          FROM kortix.project_sessions s
          JOIN chain ON s.session_id = chain.parent
         WHERE s.project_id = ${projectId}::uuid AND chain.depth < ${MAX_SPAWN_ANCESTORS}
      )
      SELECT session_id FROM chain WHERE depth > 0 ORDER BY depth
    `);
    const rows = (result as unknown as { rows?: Array<{ session_id: string }> }).rows ?? [...result];
    return rows.map((row) => row.session_id);
  },
});

/** The sessions that spawned `sessionId`, nearest first (`loadSpawnAncestors`). */
export function spawnAncestorChain(projectId: string, sessionId: string): Promise<string[]> {
  return loadSpawnAncestors(projectId, sessionId);
}

/**
 * Is the target session an ancestor of the caller's own session? A subagent
 * reads the conversation of the sessions that started it (`kortix sessions log
 * <parent>`), so its parent's brief can stay short (harness/pi `agentIdentity`).
 */
export async function isSpawnAncestor(projectId: string, boundCredentialSessionId: string | null, sessionId: string): Promise<boolean> {
  if (!boundCredentialSessionId || boundCredentialSessionId === sessionId) return false;
  return (await loadSpawnAncestors(projectId, boundCredentialSessionId)).includes(sessionId);
}

/**
 * Is the target an earlier session of the caller's own Bot chat (Bots v1, flag
 * `kortix_v2_ux`)? A rotated chat tells its new session to read the sessions it
 * replaced (`kortix sessions log <id>`, agent-bots/chat-note.ts). Both rows are
 * `agent_chat_runs` of one `chat_id`, and the target run is older. The caller
 * is a `chat` run or a `thread` worker. The target is a `chat` run, or an
 * earlier worker of the caller's own thread (a worker that replaced a gone
 * one). A read only, like `isSpawnAncestor`: never a `child` run, never a later
 * session, never another chat, never another thread's worker. In a channel
 * (`agent_chats.kind = 'channel'`) a worker runs as the person who started it,
 * so the target must also be requested by the person the caller's credential
 * acts for now (`actorUserId`), and by the caller run's person. A reply rebinds
 * the worker's turn to whoever posted it, so the run's creator alone is not the
 * person reading: one person never reads another person's earlier worker.
 */
export async function isEarlierChatGeneration(
  projectId: string,
  boundCredentialSessionId: string | null,
  sessionId: string,
  actorUserId: string,
): Promise<boolean> {
  if (!boundCredentialSessionId || boundCredentialSessionId === sessionId) return false;
  const result = await db.execute<{ hit: number }>(sql`
    SELECT 1 AS hit
      FROM kortix.agent_chat_runs target
      JOIN kortix.agent_chat_runs caller ON caller.chat_id = target.chat_id
      JOIN kortix.agent_chats chat ON chat.chat_id = caller.chat_id
     WHERE caller.session_id = ${boundCredentialSessionId} AND caller.trigger IN ('chat', 'thread')
       AND target.session_id = ${sessionId}
       AND (target.trigger = 'chat'
            OR (target.trigger = 'thread' AND caller.trigger = 'thread' AND target.thread_root_id = caller.thread_root_id))
       AND (chat.kind <> 'channel'
            OR (target.requested_by_user_id = caller.requested_by_user_id AND target.requested_by_user_id = ${actorUserId}::uuid))
       AND target.created_at < caller.created_at
       AND chat.project_id = ${projectId}::uuid
     LIMIT 1
  `);
  const rows = (result as unknown as { rows?: unknown[] }).rows ?? [...(result as unknown as unknown[])];
  return rows.length > 0;
}

type TokenTargetRow = {
  sessionId: string;
  accountId: string;
  projectId: string;
  createdBy: string | null;
  visibility: string;
  metadata: unknown;
  origin: string | null;
  initiatorType: string | null;
  spaceId: string | null;
};

/**
 * How one session looks to a session token, with no human-only power.
 *
 * `token`: the ordinary visibility rules judged for the bound credential:
 * another end user's backend session refused, the token's hidden channels
 * refused, and neither account oversight nor the trigger-run manager override
 * (both are a person's powers, never a token's). `person`: the same rules for
 * the person the token acts for, with the manager override and without
 * oversight. Null when the row is gone, deleted or in another workspace.
 */
async function tokenTargetVerdict(input: {
  userId: string;
  accountId: string;
  projectId: string;
  sessionId: string;
  boundCredentialSessionId: string;
}): Promise<{ row: TokenTargetRow; token: boolean; person: boolean } | null> {
  // Loaded here, off the hot read path: only a refused token read asks it.
  const { loadSessionAccessRows } = await import('../../notifications/access');
  const row = (await loadSessionAccessRows([input.sessionId])).get(input.sessionId) as TokenTargetRow | undefined;
  if (!row || row.projectId !== input.projectId || row.accountId !== input.accountId || sessionIsTombstoned(row)) return null;
  const [subject, grants, hidden] = await Promise.all([
    resolveShareSubject(input.userId),
    loadSessionGrants([input.sessionId]),
    hiddenSpaceIds(input.projectId, input.userId, input.boundCredentialSessionId),
  ]);
  const visibility = row.visibility as 'private' | 'project' | 'restricted';
  const rowGrants = grants.get(input.sessionId) ?? [];
  const spaceVisible = spaceVisibleFor(hidden, row.spaceId);
  const context = { metadata: row.metadata, initiatorType: row.initiatorType, spaceVisible };
  const bound = input.boundCredentialSessionId;
  const token = isProjectSessionVisibleTo(visibility, row.createdBy, rowGrants, subject,
    { origin: row.origin, sessionId: input.sessionId, callerSessionId: bound, boundCredentialSessionId: bound },
    { ...context, canManageProject: false });
  const triggerManager = !token && isTriggerRunSession(row) && isSessionTargetVisibleToCaller({
    origin: row.origin, sessionId: input.sessionId, callerSessionId: bound, boundCredentialSessionId: bound,
  }) && (await authorize(actorForUser(input.userId, input.accountId), 'project.trigger.update', { type: 'project', id: input.projectId })).allowed;
  const person = token || (triggerManager && spaceVisible && isProjectSessionVisibleTo(visibility, row.createdBy, rowGrants, subject,
    { origin: row.origin, sessionId: input.sessionId, callerSessionId: null, boundCredentialSessionId: null },
    { ...context, canManageProject: true }));
  return { row, token, person };
}

/**
 * May a session token read `sessionId` as a session it may message (`peerRead`,
 * the proxy's file and log reads)? Three things at once: the `peer-messages`
 * rule (the person the token acts for may prompt the session, and the agent's
 * grant holds `project.session.start`), and the session's own visibility judged
 * for the token itself (`tokenTargetVerdict`): never another end user's backend
 * session, never a hidden channel, never through oversight or the trigger-run
 * manager override.
 */
export async function sessionTokenMayMessage(input: {
  userId: string;
  accountId: string;
  projectId: string;
  sessionId: string;
  agentMayPrompt: boolean;
  boundCredentialSessionId: string | null;
}): Promise<boolean> {
  if (!input.agentMayPrompt || !input.boundCredentialSessionId) return false;
  const verdict = await tokenTargetVerdict({ ...input, boundCredentialSessionId: input.boundCredentialSessionId });
  if (!verdict?.token) return false;
  const { mayPromptSessions } = await import('../../notifications/access');
  return (await mayPromptSessions(input.userId, input.accountId, [input.sessionId])).has(input.sessionId);
}

/** Does the actor's agent grant hold `project.session.start`? No grant: yes, as for messages. */
export function agentGrantMayPrompt(actor: Actor | null | undefined): boolean {
  return agentMayPerform(actor ? credentialAgentGrant(actor) : null, PROJECT_ACTIONS.PROJECT_SESSION_START);
}

/**
 * Is the machine-owner lookup capable of changing the verdict?
 *
 * `mayManageSessionSharing` is `isOwner || (canManageProject && ownerIsMachine)`.
 * The owner short-circuits it, and a caller with no manage role can never reach
 * the second term — so in both cases the answer is already decided and the
 * query is pure cost. `loadVisibleSession` runs on most session routes, and the
 * overwhelmingly common caller is a user reading their OWN session, so skipping
 * it there keeps this change off the hot path entirely.
 *
 * The `false` reported in the skipped cases is never read as a fact about the
 * session: its one consumer is the predicate above, which discards it.
 */
function ownerIsMachineCanMatter(isOwner: boolean, canManageProject: boolean): boolean {
  return !isOwner && canManageProject;
}

/**
 * Does this session have a MACHINE owner rather than a human one?
 *
 * True when `created_by` is empty, or names a service account of this account —
 * the identity every trigger/agent run is stamped with. It is the one case
 * where a project manager governs sharing, because no human is there to.
 *
 * Deliberately a POSITIVE test for "is a service account" and not a negative
 * test for "is an account member": a lookup failure, a removed user, or a stale
 * principal all answer `false` and keep the session owner-only. Denying a
 * manager is recoverable; widening a private session is not.
 */
export async function sessionOwnerIsMachine(
  accountId: string,
  createdBy: string | null,
): Promise<boolean> {
  if (!createdBy) return true;
  return loadPrincipalIsServiceAccount(accountId, createdBy);
}

/**
 * Does this caller carry its user's project-management standing?
 *
 * A session-bound AGENT credential does not: it acts for one session, so it
 * must not inherit the launching user's `manage` role and, through it, the
 * trigger-session override that would expose sibling sessions.
 *
 * Keyed on the AGENT binding, never on `callerSessionId`. That field holds the
 * SUPABASE LOGIN session id for every signed-in human (middleware/auth.ts:285,
 * :341), so keying on it would strip managers of `canManageProject` — and with
 * it `canManageLifecycle` — producing a 403 on stop, restart, delete and
 * change-model for every manager who is not the owner.
 *
 * Standing is the engine's `project.members.manage` verdict, so a custom role
 * that holds the leaf has it and the role label plays no part.
 */
export async function callerHasManagerStanding(
  loaded: { actor?: Actor | null; row: { projectId: string } },
  boundCredentialSessionId: string | null,
): Promise<boolean> {
  if (boundCredentialSessionId !== null || !loaded.actor) return false;
  return (
    await authorize(loaded.actor, 'project.members.manage', { type: 'project', id: loaded.row.projectId })
  ).allowed;
}

/**
 * Manager standing for the session LIST/serialization path: the
 * `project.members.manage` capability probe, behind the same binding gate as
 * `callerHasManagerStanding`.
 *
 * The list route used to compute this from the role alone, so a session-bound
 * agent credential launched by a manager saw `can_manage_lifecycle: true` on
 * every row while DELETE — which derives standing through `loadVisibleSession`
 * and strips bound credentials — refused it with the owner-or-manager 403. One
 * caller, two answers. Deriving both from this predicate ends the disagreement,
 * and it also closes the `scope=project` inventory to bound credentials, which
 * were never meant to wield the launching user's manage role.
 *
 * The probe is injected, not imported: it needs the request context, and taking
 * it as a thunk keeps this decidable in a unit test without one. It is never
 * invoked for a bound credential — standing there is false before any I/O.
 */
export async function viewerManagerStanding(
  boundCredentialSessionId: string | null,
  probeManageCapability: () => Promise<boolean>,
): Promise<boolean> {
  if (boundCredentialSessionId !== null) return false;
  return probeManageCapability();
}

/**
 * A soft-deleted session is gone for every runtime verb, exactly as it is for
 * the read-by-id and the default list. `deleteSession` only stamps
 * `metadata.deletedAt` (the row itself survives for `scope=project` tombstone
 * inventory), so any route that loads a session by id and then acts on it must
 * ask this first — `/start` and `/restart` used to skip it, answer
 * `stage: "stopped"` / 202 on a deleted session, and leave the UI looping on a
 * Restart button that could never work (a SampleCo session, 2026-08-24).
 */
export function sessionIsTombstoned(row: { metadata: unknown }): boolean {
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  return typeof metadata.deletedAt === 'string';
}

/**
 * Audit a session read that only account session oversight allowed. Deduped to
 * one event per (admin, session) per hour: `loadVisibleSession` runs on every
 * poll of an open session, and one row per poll would bury the log. The first
 * open is always recorded on each replica.
 */
const OVERSIGHT_AUDIT_WINDOW_MS = 60 * 60 * 1000;
const OVERSIGHT_AUDIT_MAX_ENTRIES = 5_000;
const oversightAuditedAt = new Map<string, number>();

async function recordOversightSessionRead(input: {
  accountId: string;
  userId: string;
  sessionId: string;
  ownerId: string | null;
  visibility: string;
  /** The My Kortix session that read for its person (`personRead`). */
  viaMyKortixSessionId?: string;
}): Promise<void> {
  const key = `${input.userId}|${input.sessionId}|${input.viaMyKortixSessionId ?? ''}`;
  const now = Date.now();
  const last = oversightAuditedAt.get(key);
  if (last !== undefined && now - last < OVERSIGHT_AUDIT_WINDOW_MS) return;
  if (oversightAuditedAt.size >= OVERSIGHT_AUDIT_MAX_ENTRIES) oversightAuditedAt.clear();
  oversightAuditedAt.set(key, now);
  await recordAuditEvent({
    accountId: input.accountId,
    actorUserId: input.userId,
    action: 'project.admin_oversight_session_read',
    resourceType: 'project_session',
    resourceId: input.sessionId,
    metadata: {
      via: 'account_session_oversight',
      sessionOwnerId: input.ownerId,
      sessionVisibility: input.visibility,
      ...(input.viaMyKortixSessionId ? { myKortixSessionId: input.viaMyKortixSessionId } : {}),
    },
  });
}

/**
 * My Kortix reads what its person opens through the trigger-run manager
 * override or account oversight, for a session no person owns
 * (`my-kortix-person.ts`). The caller has already checked the private-channel
 * and backend-sibling gates. A private session another member started stays
 * closed. Oversight reads are audited like the person's own.
 */
async function myKortixPersonRead(
  loaded: VisibleSessionRequest,
  row: ProjectSessionRow,
  ownership: SessionNarrowingContext,
  boundCredentialSessionId: string | null,
  person: MyKortixPerson | undefined,
): Promise<boolean> {
  const resolved = person ?? (await resolveMyKortixPerson(loaded, boundCredentialSessionId));
  const personId = resolved.personId;
  if (!personId || personId !== loaded.userId || !boundCredentialSessionId) return false;
  if (row.spaceId && resolved.foreignDms.has(row.spaceId)) return false;
  if (!(await sessionOwnerIsMachine(loaded.row.accountId, row.createdBy))) return false;
  if (isTriggerRunSession(row) && (await sessionManagerStanding(loaded, ownership, row, null))) return true;
  if (!(await hasAccountSessionOversight(personId, loaded.row.accountId))) return false;
  await recordOversightSessionRead({
    accountId: loaded.row.accountId,
    userId: personId,
    sessionId: row.sessionId,
    ownerId: row.createdBy ?? null,
    visibility: row.visibility,
    viaMyKortixSessionId: boundCredentialSessionId,
  });
  return true;
}

/** Who My Kortix reads for, resolved once per request (`my-kortix-person.ts`). */
type MyKortixPerson = { personId: string | null; foreignDms: ReadonlySet<string> };

async function resolveMyKortixPerson(
  loaded: VisibleSessionRequest,
  boundCredentialSessionId: string | null,
): Promise<MyKortixPerson> {
  const personId = await myKortixPersonId(loaded.actor, boundCredentialSessionId);
  return {
    personId,
    foreignDms: personId ? await foreignDmSpaceIds(loaded.row.projectId, personId) : new Set(),
  };
}

/** The `loaded` shape `loadVisibleSession` and its helpers receive. */
type VisibleSessionRequest = {
  row: ProjectRow;
  userId: string;
  actor?: Actor | null;
};

async function sessionReadPrefetch(
  loaded: VisibleSessionRequest,
  sessionId: string,
  boundCredentialSessionId: string | null,
): Promise<{ row: ProjectSessionRow; subject: ShareSubject; grants: SecretGrant[]; hidden: Set<string> } | null> {
  // The caller's share subject (their groups), the session's grants and the
  // caller's hidden private channels are keyed on the caller and the session
  // id, not on anything the row returns, so all four reads go out together.
  // Every session-scoped route pays this path, and one behind the other is
  // four round trips.
  const subjectRead = resolveShareSubject(loaded.userId);
  const grantsRead = loadSessionGrants([sessionId]);
  const hiddenRead = hiddenSpaceIds(loaded.row.projectId, loaded.userId, boundCredentialSessionId);
  subjectRead.catch(() => undefined);
  grantsRead.catch(() => undefined);
  hiddenRead.catch(() => undefined);
  const row = await loadProjectSessionRow(loaded, sessionId);
  if (!row) return null;
  const subject = await subjectRead;
  const grants = (await grantsRead).get(sessionId) ?? [];
  return { row, subject, grants, hidden: await hiddenRead };
}

async function sessionManagerStanding(
  loaded: VisibleSessionRequest,
  ownership: SessionNarrowingContext,
  row: ProjectSessionRow,
  boundCredentialSessionId: string | null,
): Promise<boolean> {
  let canManageProject = await callerHasManagerStanding(loaded, boundCredentialSessionId);
  if (
    !canManageProject &&
    boundCredentialSessionId === null &&
    isSessionTargetVisibleToCaller(ownership) &&
    isTriggerRunSession(row)
  ) {
    canManageProject = loaded.actor
      ? (
          // `project.trigger.update`, not `project.members.manage` (Marko,
          // 2026-09-03: "wtf, based on members.manage you get access to the
          // triggered sessions"). Whoever may change what a trigger does may
          // read what it produced; administering people is a different power
          // and must not unlock session content.
          await authorize(loaded.actor, 'project.trigger.update', {
            type: 'project',
            id: loaded.row.projectId,
          })
        ).allowed
      : false;
  }
  return canManageProject;
}

/** Per-route widening of a session read. */
export type SessionReadOptions = {
  /**
   * Account session oversight (`hasAccountSessionOversight`) opens the session
   * here. Oversight reads the chat only: the session, its messages, its log and
   * its events, plus the admin actions that expose no content (rename, stop,
   * restart, recover, delete, restore). A turn, the box (the proxy, files,
   * terminal, preview, runtime) and a change of who reaches the session never
   * pass it, so it is off unless a route opts in.
   */
  oversight?: boolean;
  /**
   * A session token may read the sessions up its spawn chain (`isSpawnAncestor`). Only a
   * route that reads and changes nothing passes it: every other route treats a visible session
   * as one the caller may act on (prompt it, answer its permission requests).
   */
  spawnAncestorRead?: boolean;
  /**
   * A session token reads the sessions it may message (`sessionTokenMayMessage`): a read
   * and a wake, never ownership. Set on the read routes and on `/start`, which messaging
   * does too (a message to a stopped session wakes it).
   */
  peerRead?: boolean;
  /** Audited content read only. Never set on mutation or writable proxy paths. */
  triggerReaderRead?: boolean;
  /**
   * A My Kortix token reads with its person's standing (`my-kortix-person.ts`):
   * the trigger-run manager override and account oversight, for sessions no
   * person owns. A read, never ownership or lifecycle. Content reads only, like
   * `triggerReaderRead`: never on a route that changes the session.
   */
  personRead?: boolean;
  /** `personRead` resolved once for a list: one token read, not one per row. */
  myKortixPerson?: MyKortixPerson;
  readerPrincipal?: TriggerReaderPrincipal;
  readerSpaceKinds?: ReadonlyMap<string, string>;
};

async function sessionReadAccess(
  loaded: VisibleSessionRequest,
  row: ProjectSessionRow,
  sessionId: string,
  subject: ShareSubject,
  grants: SecretGrant[],
  callerSessionId: string | null,
  boundCredentialSessionId: string | null,
  hidden: ReadonlySet<string>,
  opts: SessionReadOptions = {},
): Promise<{ canManageProject: boolean; isOwner: boolean } | null> {
  const spaceVisible = spaceVisibleFor(hidden, row.spaceId);
  const ownership = {
    origin: row.origin ?? null,
    sessionId,
    callerSessionId,
    boundCredentialSessionId,
  };
  const canManageProject = await sessionManagerStanding(loaded, ownership, row, boundCredentialSessionId);
  const visibility = row.visibility as 'private' | 'project' | 'restricted';
  let visible = isProjectSessionVisibleTo(
    visibility,
    row.createdBy,
    grants,
    subject,
    ownership,
    { metadata: row.metadata, initiatorType: row.initiatorType, canManageProject, spaceVisible },
  );
  // Account session oversight: asked only when ordinary visibility refused, so
  // the common path never pays for it, only for a human credential, and only
  // on a route that opts in (`oversight`: the chat reads and content-free actions).
  if (
    !visible &&
    opts.oversight === true &&
    boundCredentialSessionId === null &&
    (await hasAccountSessionOversight(loaded.userId, loaded.row.accountId))
  ) {
    visible = isProjectSessionVisibleTo(visibility, row.createdBy, grants, subject, ownership, {
      metadata: row.metadata,
      initiatorType: row.initiatorType,
      canManageProject,
      accountSessionOversight: true,
      spaceVisible,
    });
    if (visible) {
      await recordOversightSessionRead({
        accountId: loaded.row.accountId,
        userId: loaded.userId,
        sessionId,
        ownerId: row.createdBy ?? null,
        visibility: row.visibility,
      });
    }
  }
  // A Space the caller sees shares the sessions in it (session-group-access.ts).
  // Asked only when the rules above refused; never for an agent principal (it
  // reads only its own sessions), across a hidden private channel, or to a
  // sibling backend session.
  if (
    !visible &&
    spaceVisible &&
    !(loaded.actor && isAgentPrincipalActor(loaded.actor)) &&
    isSessionTargetVisibleToCaller(ownership) &&
    resolveFeatureFlag(loaded.row.metadata, 'session_groups') &&
    (await sessionSharedThroughGroup(loaded.row.projectId, loaded.userId, row))
  ) {
    visible = true;
  }
  // An agent session always opens itself and the sessions it spawned. A trigger
  // run's `created_by` is the agent's service account, never the token's user, so
  // the ownership rule above refuses it its own row (404 on `kortix reminders`).
  if (
    !visible &&
    spaceVisible &&
    loaded.actor &&
    isAgentPrincipalActor(loaded.actor) &&
    agentSessionStanding(boundCredentialSessionId, row, false).isOwner
  ) {
    visible = true;
  }
  // A session token reads the sessions that spawned its session: a read, never ownership,
  // and only on a read route (`spawnAncestorRead`). Asked only when the rules above or the
  // agent standing below would refuse the row.
  const agentPrincipal = Boolean(loaded.actor && isAgentPrincipalActor(loaded.actor));
  const ancestor =
    opts.spawnAncestorRead === true &&
    (!visible || (agentPrincipal && !agentSessionStanding(boundCredentialSessionId, row, visible).visible)) &&
    spaceVisible &&
    ((await isSpawnAncestor(loaded.row.projectId, boundCredentialSessionId, sessionId)) ||
      // A Bot chat's session reads the chat's earlier sessions, on the same read routes.
      (resolveFeatureFlag(loaded.row.metadata, 'kortix_v2_ux') &&
        (await isEarlierChatGeneration(loaded.row.projectId, boundCredentialSessionId, sessionId, loaded.userId))));
  if (ancestor) visible = true;
  // A session token reads what it may message: the `peer-messages` rule, one predicate.
  // Asked only when every rule above refused the row, never across a hidden channel
  // or to another end user's backend session.
  const peer =
    opts.peerRead === true &&
    !ancestor &&
    boundCredentialSessionId !== null &&
    (!visible || (agentPrincipal && !agentSessionStanding(boundCredentialSessionId, row, visible).visible)) &&
    spaceVisible &&
    isSessionTargetVisibleToCaller(ownership) &&
    (await sessionTokenMayMessage({
      userId: loaded.userId,
      accountId: loaded.row.accountId,
      projectId: loaded.row.projectId,
      sessionId,
      agentMayPrompt: agentGrantMayPrompt(loaded.actor),
      boundCredentialSessionId,
    }));
  if (peer) visible = true;
  const reader = opts.triggerReaderRead === true &&
    (!visible || (agentPrincipal && !agentSessionStanding(boundCredentialSessionId, row, visible, ancestor || peer).visible)) && spaceVisible && isSessionTargetVisibleToCaller(ownership) &&
    await mayReadTriggerSession(row, opts.readerPrincipal ?? await triggerReaderPrincipal(loaded.actor, loaded.row.projectId, boundCredentialSessionId), opts.readerSpaceKinds);
  // My Kortix reads with its person's standing, on a read route only. Asked
  // only when every rule above refused, so no other caller pays for it.
  const person = opts.personRead === true && !visible && !reader && spaceVisible &&
    isSessionTargetVisibleToCaller(ownership) &&
    await myKortixPersonRead(loaded, row, ownership, boundCredentialSessionId, opts.myKortixPerson);
  if (person) return { canManageProject, isOwner: false };
  if (!visible && !reader) return null;
  let isOwner = row.createdBy === loaded.userId;
  if (agentPrincipal) {
    // Spec §2: never the launcher's standing. Checked after the ordinary
    // rules so it can only narrow them.
    const standing = agentSessionStanding(boundCredentialSessionId, row, visible, ancestor || peer);
    if (!standing.visible && !reader) return null;
    isOwner = standing.isOwner;
  }
  return { canManageProject, isOwner };
}

/** The per-session shape both read paths return. */
type VisibleSessionAccess = {
  row: ProjectSessionRow;
  subject: ShareSubject;
  grants: SecretGrant[];
  isOwner: boolean;
  canManageProject: boolean;
  canManageLifecycle: boolean;
  canManageSharing: boolean;
  ownerIsMachine: boolean;
};

async function finalizeVisibleAccess(
  loaded: VisibleSessionRequest,
  row: ProjectSessionRow,
  subject: ShareSubject,
  grants: SecretGrant[],
  access: { canManageProject: boolean; isOwner: boolean },
): Promise<VisibleSessionAccess> {
  const { canManageProject, isOwner } = access;
  const ownerIsMachine = ownerIsMachineCanMatter(isOwner, canManageProject)
    ? await sessionOwnerIsMachine(loaded.row.accountId, row.createdBy)
    : false;
  return {
    row,
    subject,
    grants,
    isOwner,
    canManageProject,
    canManageLifecycle: isOwner || canManageProject,
    canManageSharing: mayManageSessionSharing({ isOwner, canManageProject, ownerIsMachine }),
    ownerIsMachine,
  };
}

/** Content-only reads need neither the sharing editor's full grant list nor
 * lifecycle capabilities. Only restricted non-owner reads can depend on grants. */
export async function loadVisibleSessionRow(
  loaded: VisibleSessionRequest,
  sessionId: string,
  callerSessionId: string | null,
  boundCredentialSessionId: string | null,
  opts: SessionReadOptions,
): Promise<ProjectSessionRow | null> {
  const row = await loadProjectSessionRow(loaded, sessionId);
  if (!row) return null;
  const needsGrants = row.visibility === 'restricted' && row.createdBy !== loaded.userId;
  const [subject, grants, hidden] = await Promise.all([
    needsGrants ? resolveShareSubject(loaded.userId) : { userId: loaded.userId, groupIds: [] },
    needsGrants ? loadSessionGrants([sessionId]) : null,
    hiddenSpaceIds(loaded.row.projectId, loaded.userId, boundCredentialSessionId),
  ]);
  const access = await sessionReadAccess(
    loaded, row, sessionId, subject, grants?.get(sessionId) ?? [], callerSessionId, boundCredentialSessionId, hidden, opts,
  );
  return access ? row : null;
}

export async function loadVisibleSession(
  loaded: {
    row: ProjectRow;
    userId: string;
    /** The request's canonical principal. Absent only in tests that build a
     *  `loaded` shape by hand; the members.manage probe below then declines
     *  rather than widening. */
    actor?: Actor | null;
  },
  sessionId: string,
  /**
   * The CALLER's own session, when the credential is bound to one (a sandbox
   * token: `c.get('sessionId')`). Null/undefined for a human or for a wrapper's
   * own backend credential. Required to stop a sandbox reaching a SIBLING
   * backend session — every KaaB session shares one `created_by`, so ownership
   * alone cannot separate them. See isSessionVisibleTo.
   */
  callerSessionId: string | null,
  /**
   * The caller's AGENT/SANDBOX token binding — always `callerKortixSessionId(c)`.
   *
   * Separate from `callerSessionId` on purpose. 14 of this function's call sites
   * pass the RAW `c.get('sessionId')` for that one, and `resolveSupabaseAuth`
   * (middleware/auth.ts:285, :341) sets it to the SUPABASE LOGIN session id for
   * every signed-in human — so it cannot be read as "an agent token".
   * ONLY the trigger-session manager override reads this field.
   */
  boundCredentialSessionId: string | null,
  opts: SessionReadOptions = {},
): Promise<VisibleSessionAccess | null> {
  const prefetch = await sessionReadPrefetch(loaded, sessionId, boundCredentialSessionId);
  if (!prefetch) return null;
  const { row, subject, grants, hidden } = prefetch;
  const access = await sessionReadAccess(
    loaded, row, sessionId, subject, grants, callerSessionId, boundCredentialSessionId, hidden, opts,
  );
  if (!access) return null;
  return finalizeVisibleAccess(loaded, row, subject, grants, access);
}

/** The refusal text of a route that oversight does not open; the code is `session_read_only`. */
export const OVERSIGHT_CHAT_ONLY_ERROR =
  'You can read this session\'s chat through account session oversight, and nothing more. ' +
  'Only its owner and the people it is shared with can do this.';

/**
 * Whether the caller reaches this session through account session oversight
 * alone, for a refusal path: the route refused the session without
 * `oversight`, and answers 403 `session_read_only` instead of 404 when this
 * is true. Never a grant.
 */
export async function readsThroughOversightOnly(
  loaded: VisibleSessionRequest,
  sessionId: string,
  callerSessionId: string | null,
  boundCredentialSessionId: string | null,
): Promise<boolean> {
  if (boundCredentialSessionId !== null) return false;
  const readable = await loadVisibleSession(loaded, sessionId, callerSessionId, boundCredentialSessionId, { oversight: true });
  return readable !== null && !sessionIsTombstoned(readable.row);
}

/**
 * The session `sessionId` of the loaded project when this caller may read it
 * and it is not deleted, else null: the read test of the session routes
 * (`guardSession`), with no request. `binding`: the caller's Kortix session
 * binding (`callerKortixSessionId`), null for a person.
 */
export async function readableSession(
  loaded: Parameters<typeof loadVisibleSession>[0],
  sessionId: string,
  binding: string | null,
): Promise<VisibleSessionAccess | null> {
  const session = await loadVisibleSession(loaded, sessionId, binding, binding);
  return session && !sessionIsTombstoned(session.row) ? session : null;
}

/**
 * Whether a person whose read of `sessionId` was refused may ask for it
 * (`request_access`, ./grant-requests.ts). Never a grant. False for a machine
 * caller, for an unknown or deleted session, for one no share can open to
 * them (another member's private channel or direct chat, or a private Space),
 * and for one nobody could decide (its person left; a machine's session that
 * managers cannot open). Those stay a plain 404, so the answer tells nothing
 * about them.
 */
export async function sessionAccessRequestable(
  loaded: VisibleSessionRequest,
  sessionId: string,
  boundCredentialSessionId: string | null,
): Promise<boolean> {
  if (!isHumanCaller({ credentialKind: loaded.actor?.credential.kind, boundSessionId: boundCredentialSessionId })) return false;
  const row = await loadProjectSessionRow(loaded, sessionId);
  if (!row || sessionIsTombstoned(row)) return false;
  const [hidden, foreignDms, privateSpace, owners] = await Promise.all([
    hiddenSpaceIds(loaded.row.projectId, loaded.userId, boundCredentialSessionId),
    foreignDmSpaceIds(loaded.row.projectId, loaded.userId),
    privateSpaceOfSession(loaded.row.projectId, sessionId),
    row.createdBy ? accountMembersAmong(loaded.row.accountId, [row.createdBy]) : [],
  ]);
  if (!spaceVisibleFor(hidden, row.spaceId) || !spaceVisibleFor(foreignDms, row.spaceId) || privateSpace !== null) return false;
  return owners.length > 0 || (isTriggerRunSession(row) && (await sessionOwnerIsMachine(loaded.row.accountId, row.createdBy)));
}

/**
 * Why an agent session's token may not read a session its person may read,
 * or null when that is not the reason for the refusal.
 *
 * A read route answers `404` when `loadVisibleSession` refuses. For an agent
 * token that hid the cause: `sessions message` reaches a session the person may
 * prompt, while `sessions info/log/cp` of the same id answered "not found".
 * When the person the token acts for may see the session, its existence is no
 * secret from this caller, so the route answers `403` with this reason. A token
 * reads what it may message (`peerRead`), so the reason is why it may not. A
 * session the person may not see, a deleted one, another end user's backend
 * session and a hidden channel's thread stay `404`.
 */
export async function agentSessionReadRefusal(
  loaded: VisibleSessionRequest,
  sessionId: string,
  boundCredentialSessionId: string | null,
): Promise<{ error: string; code: 'session_not_readable_by_agent' } | null> {
  if (!loaded.actor || !isAgentPrincipalActor(loaded.actor) || !boundCredentialSessionId) return null;
  const verdict = await tokenTargetVerdict({
    userId: loaded.userId,
    accountId: loaded.row.accountId,
    projectId: loaded.row.projectId,
    sessionId,
    boundCredentialSessionId,
  });
  if (!verdict?.person) return null;
  const agent = credentialAgentGrant(loaded.actor)?.agent ?? 'this agent';
  const short = sessionId.slice(0, 8);
  const reads = 'its own session, the sessions it started, the sessions that started it, sessions shared with the workspace, and sessions it may message';
  const why = !agentGrantMayPrompt(loaded.actor)
    ? `it may not message other sessions: its kortix_permissions lack ${toWorkspaceAction(PROJECT_ACTIONS.PROJECT_SESSION_START)}`
    : !verdict.token
      ? `its person sees that trigger run with a manager's standing, which an agent token never carries. Message it: kortix sessions message ${short} "…"`
      : `the person it acts for may see session ${short} but may not prompt it`;
  return {
    code: 'session_not_readable_by_agent',
    error: `Agent "${agent}" reads ${reads}. It may not read session ${short}: ${why}.`,
  };
}

/**
 * The LIST counterpart of `loadVisibleSession` — the same visibility verdicts
 * for many sessions at once, against a bounded statement count.
 *
 * The single-session path costs 3 reads per session (row, share subject, session
 * grants) plus the service-account owner probe. A list route that gated N rows
 * through `loadVisibleSession` issued those 3N reads in ONE `Promise.all` —
 * measured at 64 statements for one `GET /v1/projects/:id/reminders` request
 * (KRTX-532) — and on a 5-connection per-task pool that fan-out alone queues
 * every concurrent statement on the task behind it. This helper reads the rows
 * with one `inArray`, the caller's subject once (it is per-caller, identical
 * for every row), and the grants in one batched read. The per-row verdicts then
 * run through the SAME `sessionReadAccess` rules as the single path — one copy
 * of the security decision, shared — and the rare per-row escape hatches
 * (trigger authorization, oversight) stay exactly where
 * they were: per row, only when a verdict was refused without them.
 *
 * The owner probe (`service_accounts` lookup) stays memoized per creator, so a
 * list of agent sessions pays once per distinct `created_by`, not per row.
 *
 * Sessions not present in this project, or invisible under the ordinary rules,
 * are simply absent from the returned map — a list route filters by membership
 * (`map.has`) exactly as it did with per-row nulls.
 */
export async function loadVisibleSessionsForList(
  loaded: VisibleSessionRequest,
  sessionIds: readonly string[],
  callerSessionId: string | null,
  boundCredentialSessionId: string | null,
  opts: SessionReadOptions = {},
): Promise<Map<string, VisibleSessionAccess>> {
  const ids = [...new Set(sessionIds.filter(Boolean))];
  const out = new Map<string, VisibleSessionAccess>();
  if (ids.length === 0) return out;
  // One batched read for the rows, and the two per-caller reads — subject and
  // grants — issued together with it, exactly like the single-session prefetch
  // but once for the whole list instead of once per row.
  const subjectRead = resolveShareSubject(loaded.userId);
  const grantsRead = loadSessionGrants(ids);
  const hiddenRead = hiddenSpaceIds(loaded.row.projectId, loaded.userId, boundCredentialSessionId);
  subjectRead.catch(() => undefined);
  grantsRead.catch(() => undefined);
  hiddenRead.catch(() => undefined);
  const rows = await db
    .select()
    .from(projectSessions)
    .where(and(
      eq(projectSessions.projectId, loaded.row.projectId),
      eq(projectSessions.accountId, loaded.row.accountId),
      inArray(projectSessions.sessionId, ids),
    ));
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  if (byId.size === 0) return out;
  const subject = await subjectRead;
  const grants = await grantsRead;
  const hidden = await hiddenRead;
  const readerPrincipal = opts.triggerReaderRead
    ? await triggerReaderPrincipal(loaded.actor, loaded.row.projectId, boundCredentialSessionId)
    : undefined;
  const readerSpaceKinds = readerPrincipal && readerPrincipal.kind !== 'none'
    ? await triggerReaderSpaceKinds(loaded.row.projectId, rows.flatMap((row) => row.spaceId ? [row.spaceId] : []))
    : undefined;
  const myKortixPerson = opts.personRead && boundCredentialSessionId
    ? await resolveMyKortixPerson(loaded, boundCredentialSessionId)
    : undefined;
  for (const sessionId of ids) {
    const row = byId.get(sessionId);
    if (!row) continue;
    const access = await sessionReadAccess(
      loaded, row, sessionId, subject, grants.get(sessionId) ?? [], callerSessionId, boundCredentialSessionId, hidden, { ...opts, readerPrincipal, readerSpaceKinds, myKortixPerson },
    );
    if (!access) continue;
    out.set(sessionId, await finalizeVisibleAccess(loaded, row, subject, grants.get(sessionId) ?? [], access));
  }
  return out;
}

/**
 * Load a session for PUBLIC-SHARE management — a distinct question from
 * `loadVisibleSession`'s "can this user read the session's content".
 *
 * Deliberately skips the content-visibility gate. Reusing `loadVisibleSession`
 * here was a bug: a private session (the default) is invisible to everyone but
 * its creator, so the route 404'd before any permission check ran, even for a
 * real project manager. A project member with no manage rights still gets a
 * truthful 403 (permission denied) here, not a 404 (resource hidden) — they
 * are a legitimate member of the project the session lives in, not a stranger.
 *
 * Two verdicts come back, and the routes must not confuse them:
 *
 *  - `canManageLifecycle` (owner OR manager) lists and REVOKES share links.
 *    Revoking only ever removes access, so a manager killing a leak on a
 *    session they cannot read is exactly the operation you want available.
 *  - `canManageSharing` (see mayManageSessionSharing) MINTS them. A public
 *    share link is unauthenticated, so a manager minting one against a private
 *    session they cannot read would hand themselves the content the visibility
 *    gate denied them — the same escalation the member-sharing rule closes.
 */
export async function loadSessionForSharing(
  loaded: { row: ProjectRow; userId: string; actor?: Actor | null },
  sessionId: string,
  /**
   * The caller's AGENT/SANDBOX token binding — always `callerKortixSessionId(c)`,
   * never the raw `c.get('sessionId')` (that is the Supabase LOGIN session id
   * for a signed-in human, which would narrow every human away from a
   * backend-origin session). Sharing is the worst surface to leave unnarrowed:
   * a public share is UNAUTHENTICATED and its router is mounted before auth,
   * so minting one against another end-user's session exposes their live app
   * port and workspace files to anyone holding the URL.
   */
  boundCredentialSessionId: string | null,
): Promise<{
  row: ProjectSessionRow;
  isOwner: boolean;
  canManageProject: boolean;
  /** List + revoke a public share — manager-tier: revoking only ever removes access. */
  canManageLifecycle: boolean;
  /** MINT a public share — owner-governed, same rule as member sharing. */
  canManageSharing: boolean;
  ownerIsMachine: boolean;
} | null> {
  const row = await loadProjectSessionRow(loaded, sessionId);
  if (!row) return null;
  // Apply only the session-bound KaaB narrowing here. Human project members
  // must reach the sharing permission check and receive 403 when it rejects
  // them. Session-content visibility does not govern share management.
  if (!isSessionTargetVisibleToCaller({
    origin: row.origin ?? null,
    sessionId,
    callerSessionId: boundCredentialSessionId,
    boundCredentialSessionId,
  })) {
    return null;
  }
  // A thread of a private channel the caller is not in is not found here
  // either: a manager outside the channel must not mint a
  // public link to content the channel hides from them. Its members may share
  // it.
  if (!spaceVisibleFor(await hiddenSpaceIds(loaded.row.projectId, loaded.userId, boundCredentialSessionId), row.spaceId)) {
    return null;
  }
  let isOwner = row.createdBy === loaded.userId;
  if (loaded.actor && isAgentPrincipalActor(loaded.actor)) {
    // Spec §2: an agent session manages share links only for sessions it
    // owns (its own and its children), never the launcher's others.
    const standing = agentSessionStanding(boundCredentialSessionId, row, true);
    if (!standing.visible) return null;
    isOwner = standing.isOwner;
  }
  // Same standing rule as loadVisibleSession: a session-bound credential acts
  // for one session and does not carry the launching user's manage role.
  const canManageProject = await callerHasManagerStanding(loaded, boundCredentialSessionId);
  const ownerIsMachine = ownerIsMachineCanMatter(isOwner, canManageProject)
    ? await sessionOwnerIsMachine(loaded.row.accountId, row.createdBy)
    : false;
  return {
    row,
    isOwner,
    canManageProject,
    canManageLifecycle: isOwner || canManageProject,
    canManageSharing: mayManageSessionSharing({ isOwner, canManageProject, ownerIsMachine }),
    ownerIsMachine,
  };
}
