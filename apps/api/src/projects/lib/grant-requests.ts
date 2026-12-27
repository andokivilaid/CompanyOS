/**
 * Access requests: one resource, one level, for a person or an agent.
 *
 * Every principal holds its own access. When a person or an agent lacks one,
 * it asks for it here instead of failing: `POST /workspaces/:id/grant-requests`
 * with the resource, the level and why. Whoever could grant it directly
 * decides it. An allow runs the exact route that grant goes through, with the
 * decider's own credential (`grantCallFor`), so "who may approve" is "who may
 * grant": the route's own checks decide (project.agent.write and the grant
 * ceiling for an agent's lists, manage on a path for a folder, and so on), a
 * change held for review stays held, and nothing here widens anyone.
 *
 * An agent's request shows as an ask (`grant:<id>`, ./session-asks.ts) in
 * Review and on the session a person opens, and the decision reaches the
 * agent as a message in the session that asked.
 *
 *   resource      agent requester                      person requester
 *   app           its `apps` list                      the App's access list
 *   connector     its `connectors` list (a slug), or   a shared account's audience
 *                 a shared account's audience (its id)  (the account's id)
 *   secret        its `secrets` list (+ the value's    a shared value's audience
 *                 audience when that is narrowed)
 *   permission    its `kortix_permissions`             - (a role: ask for `role`)
 *   skill         its `skills` list                    -
 *   command       its `commands` list                  -
 *   extension     its `extensions` list                -
 *   tool          its `tools` list                     -
 *   folder        a Drive grant at the level           a Drive grant at the level
 *   agent         - (calling one is a rule)            may run that agent
 *   role          -                                    the workspace role `manager`
 *   session       -                                    read: joins the session's sharing
 *
 * Who may decide a request is who may grant it (`grantDecisionCheck`): a deny
 * needs the same right as an allow, and a person sees only their own requests
 * and the ones they may decide.
 */
import { agentDisplayName } from '@kortix/shared';
import { accessGrantRequests, apps, connectorConnections, projectSecrets, projectSessions } from '@kortix/db';
import { and, desc, eq, inArray, isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { loadObjectGrants } from '../../iam/authorize';
import { AGENT_FILE_WRITE_OPERATION_ACTION } from '../../iam/path-access';
import type { SharingIntent } from '../../connectors/share';
import { canonicalConnectorAlias } from '../../shared/connector-alias';
import { extractAgents } from '../agents';
import { widenAgentGrantV2 } from './agent-config-v2';
import type { ParsedManifest } from '../triggers';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { isUuid } from '../../shared/validate';
import { requestInProcess } from '../../shared/in-process-caller';
import { sessionTitleOf } from '../../notifications/session-push';
import { resolveUserIdentities } from './user-identity';
import {
  REQUESTABLE_RESOURCE_TYPES,
  REQUEST_LEVELS,
  type RequestLevel,
  type RequestableResourceType,
} from '../../iam/request-access';
import { askExpiresAt, pendingAskNotExpired } from './session-asks';

export const GRANT_RESOURCE_TYPES = REQUESTABLE_RESOURCE_TYPES;
export type GrantResourceType = RequestableResourceType;
export const GRANT_LEVELS = REQUEST_LEVELS;
export type GrantLevel = RequestLevel;

export type GrantRequester =
  | { type: 'agent'; agentName: string; serviceAccountId: string | null; sessionId: string | null; surfaceSessionId: string | null; onBehalfOfUserId: string | null }
  /** A person for themselves; with a session when their My Kortix asked for them. */
  | { type: 'user'; userId: string; sessionId?: string | null; surfaceSessionId?: string | null };

export type GrantRequestRow = typeof accessGrantRequests.$inferSelect;

/** Which resources each requester may ask for, and at which levels. */
const ALLOWED: Record<'agent' | 'user', Partial<Record<GrantResourceType, readonly GrantLevel[]>>> = {
  agent: {
    app: ['use'],
    connector: ['use'],
    secret: ['use'],
    permission: ['use'],
    skill: ['use'],
    command: ['use'],
    extension: ['use'],
    tool: ['use'],
    folder: ['read', 'write', 'manage'],
  },
  user: {
    app: ['use'],
    connector: ['use'],
    secret: ['use'],
    folder: ['read', 'write', 'manage'],
    agent: ['use'],
    role: ['use'],
    session: ['read'],
  },
};

/** The workspace roles a person may ask for: the base role is `member`, which every member holds. */
export const REQUESTABLE_ROLES = ['manager'] as const;

/** The agent's YAML list an allow widens, per resource type. */
const AGENT_LIST: Partial<Record<GrantResourceType, 'apps' | 'connectors' | 'kortix_permissions' | 'skills' | 'commands' | 'extensions' | 'tools'>> = {
  app: 'apps',
  connector: 'connectors',
  permission: 'kortix_permissions',
  skill: 'skills',
  command: 'commands',
  extension: 'extensions',
  tool: 'tools',
};

/** Null when the request shape is one Kortix can grant; else why not. */
export function grantRequestShapeError(requesterType: 'agent' | 'user', resourceType: string, level: string, resourceId: string): string | null {
  if (!(GRANT_RESOURCE_TYPES as readonly string[]).includes(resourceType)) {
    return `resource_type must be one of ${GRANT_RESOURCE_TYPES.join(', ')}`;
  }
  const levels = ALLOWED[requesterType][resourceType as GrantResourceType];
  if (!levels) {
    if (requesterType === 'user' && resourceType === 'permission') {
      return 'A person gets a workspace permission through a role: ask for the role (`role manager`).';
    }
    if (requesterType === 'agent' && resourceType === 'agent') {
      return 'Calling another agent is a rule, not a grant: a person allows it under "Call other agents" on your Kortix page.';
    }
    if (requesterType === 'agent' && resourceType === 'role') return 'An agent holds no workspace role: ask for the permission it needs (`permission <action>`).';
    return `${requesterType === 'agent' ? 'An agent' : 'A person'} cannot request ${/^[aeiou]/.test(resourceType) ? 'an' : 'a'} ${resourceType}`;
  }
  if (!(levels as readonly string[]).includes(level)) return `level must be one of ${levels.join(', ')} for ${/^[aeiou]/.test(resourceType) ? 'an' : 'a'} ${resourceType}`;
  if (resourceType === 'folder' && !parseFolderResource(resourceId)) return 'A folder is `<drive id>:<path>`, the path starting with /';
  if (resourceType === 'role' && !(REQUESTABLE_ROLES as readonly string[]).includes(resourceId)) {
    return `A person may ask for the role ${REQUESTABLE_ROLES.join(', ')}; an owner or admin role is given by an owner.`;
  }
  if (resourceType === 'session' && !isUuid(resourceId)) return 'A session is its session id';
  if (requesterType === 'user' && resourceType === 'connector' && !isUuid(resourceId)) {
    return "A person asks for one shared account: its connection id (`kortix connectors accounts`). A connector itself needs no grant: connect your own account.";
  }
  return null;
}

/** `<drive id>:/path` → its parts. */
export function parseFolderResource(resourceId: string): { driveId: string; path: string } | null {
  const at = resourceId.indexOf(':');
  if (at <= 0) return null;
  const driveId = resourceId.slice(0, at);
  const path = resourceId.slice(at + 1);
  return path.startsWith('/') ? { driveId, path } : null;
}

/**
 * Record a request, or return the open one that asks for the same thing (one
 * open request per requester, resource and level).
 */
export async function createGrantRequest(input: {
  accountId: string;
  projectId: string;
  requester: GrantRequester;
  resourceType: GrantResourceType;
  resourceId: string;
  level: GrantLevel;
  reason: string | null;
}): Promise<{ row: GrantRequestRow; created: boolean }> {
  const r = input.requester;
  const open = and(
    eq(accessGrantRequests.projectId, input.projectId),
    eq(accessGrantRequests.requesterType, r.type),
    r.type === 'agent' ? eq(accessGrantRequests.agentName, r.agentName) : eq(accessGrantRequests.requesterUserId, r.userId),
    eq(accessGrantRequests.resourceType, input.resourceType),
    eq(accessGrantRequests.resourceId, input.resourceId),
    eq(accessGrantRequests.level, input.level),
    isNull(accessGrantRequests.decidedAt),
  );
  for (let attempt = 0; ; attempt++) {
    const [existing] = await db
      .select()
      .from(accessGrantRequests)
      .where(and(open, pendingAskNotExpired(accessGrantRequests.expiresAt)))
      .limit(1);
    if (existing) return { row: existing, created: false };
    try {
      const [row] = await db
        .insert(accessGrantRequests)
        .values({
          accountId: input.accountId,
          projectId: input.projectId,
          requesterType: r.type,
          requesterUserId: r.type === 'agent' ? r.onBehalfOfUserId : r.userId,
          agentName: r.type === 'agent' ? r.agentName : null,
          serviceAccountId: r.type === 'agent' ? r.serviceAccountId : null,
          sessionId: r.sessionId ?? null,
          surfaceSessionId: r.surfaceSessionId ?? null,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          level: input.level,
          reason: input.reason,
          expiresAt: askExpiresAt(),
        })
        .returning();
      return { row: row!, created: true };
    } catch (error) {
      // Drizzle wraps the driver's 23505, so read the SQLSTATE through the cause.
      // An expired open row still holds the partial unique slot: close it and
      // retry; a concurrent live insert is returned by the next SELECT.
      if (errorSqlstate(error) !== '23505' || attempt >= 2) throw error;
      await db
        .update(accessGrantRequests)
        .set({ decidedAt: sql`now()`, decision: 'deny', updatedAt: sql`now()` })
        .where(and(open, sql`${accessGrantRequests.expiresAt} <= now()`));
    }
  }
}

export async function getGrantRequest(projectId: string, id: string): Promise<GrantRequestRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db
    .select()
    .from(accessGrantRequests)
    .where(and(eq(accessGrantRequests.projectId, projectId), eq(accessGrantRequests.id, id)))
    .limit(1);
  return row ?? null;
}

/** Open requests of a project, newest first. `sessionIds` keeps an agent's requests of those sessions. */
export async function listOpenGrantRequests(input: {
  projectId: string;
  sessionIds?: readonly string[];
  /** Only requests a session made: the ones an ask surfaces. */
  withSession?: boolean;
  limit: number;
  sessionFilter?: (column: AnyColumn) => SQL | undefined;
}): Promise<GrantRequestRow[]> {
  if (input.sessionIds && input.sessionIds.length === 0) return [];
  return db
    .select()
    .from(accessGrantRequests)
    .where(
      and(
        eq(accessGrantRequests.projectId, input.projectId),
        isNull(accessGrantRequests.decidedAt),
        pendingAskNotExpired(accessGrantRequests.expiresAt),
        input.withSession ? sql`${accessGrantRequests.sessionId} is not null` : undefined,
        input.sessionIds ? inArray(accessGrantRequests.sessionId, [...input.sessionIds]) : undefined,
        input.sessionFilter?.(accessGrantRequests.sessionId),
      ),
    )
    .orderBy(desc(accessGrantRequests.askedAt))
    .limit(input.limit);
}

/** Record a decision once. False: it was already decided. */
export async function recordGrantDecision(id: string, decision: 'allow' | 'deny', decidedBy: string): Promise<boolean> {
  const rows = await db
    .update(accessGrantRequests)
    .set({ decidedAt: sql`now()`, decision, decidedBy, updatedAt: sql`now()` })
    .where(and(eq(accessGrantRequests.id, id), isNull(accessGrantRequests.decidedAt)))
    .returning({ id: accessGrantRequests.id });
  return rows.length > 0;
}

/** What a decider reads in place of two ids: who asks, and the title of the session asked for. */
export type GrantRequestNames = { requester: string | null; resource: string | null };

/**
 * The names of `rows`, by request id. Only for a person who may decide them:
 * a session's title is content its requester may not read.
 */
export async function grantRequestNames(rows: readonly GrantRequestRow[]): Promise<Map<string, GrantRequestNames>> {
  const sessionIds = rows.flatMap((row) => (row.resourceType === 'session' ? [row.resourceId] : []));
  const [people, sessions] = await Promise.all([
    resolveUserIdentities(rows.flatMap((row) => (row.requesterType === 'user' && row.requesterUserId ? [row.requesterUserId] : []))),
    sessionIds.length > 0
      ? db.select({ id: projectSessions.sessionId, metadata: projectSessions.metadata }).from(projectSessions).where(inArray(projectSessions.sessionId, sessionIds))
      : [],
  ]);
  const titles = new Map(sessions.map((session) => [session.id, sessionTitleOf(session.metadata)]));
  return new Map(rows.map((row) => {
    const person = people.get(row.requesterType === 'user' ? (row.requesterUserId ?? '') : '');
    return [row.id, { requester: person?.displayName?.trim() || person?.email || null, resource: titles.get(row.resourceId) ?? null }];
  }));
}

/** The permissions an agent asks for in its daily work, in the words of the person who decides. */
const PERMISSION_ASK: Readonly<Record<string, string>> = {
  'review.submit': 'send work to Review',
  'review.act': 'approve and reject in Review',
  'artifact.write': 'create and edit artifacts',
  'artifact.public': 'make artifacts public',
  'file.read': 'read files',
  'file.write': 'change files',
  'connector.write': 'change connectors',
  'secret.read': 'read secrets',
  'secret.write': 'change secrets',
  'app.deploy': 'publish apps',
};

/** One line for a list row: who wants what. `names` only for a person who may decide it. */
export function grantRequestTitle(row: Pick<GrantRequestRow, 'requesterType' | 'agentName' | 'resourceType' | 'resourceId' | 'level'>, names?: GrantRequestNames): string {
  const who = row.requesterType === 'agent' ? agentDisplayName(row.agentName ?? '') || 'An agent' : (names?.requester ?? 'A person');
  const plain = row.resourceType === 'permission' ? PERMISSION_ASK[row.resourceId.replace(/^(?:workspace|project)\./, '')] : undefined;
  if (plain) return `${who} asks to ${plain}`.slice(0, 200);
  const what = row.resourceType === 'folder' ? `${row.level} on ${parseFolderResource(row.resourceId)?.path ?? row.resourceId}` : `${row.resourceType} ${names?.resource ?? row.resourceId}`;
  return `${who} asks for ${what}`.slice(0, 200);
}

/** One route call that grants a request, as the person who approves it. */
export type GrantCall = { method: 'POST' | 'PUT' | 'PATCH' | 'GET'; path: string; body?: unknown };

type GrantRefusal = { error: string; code: string };

/** A narrowed audience (a shared account, a shared value) the request names, by its object id. */
type AudienceTarget = { objectType: 'connection' | 'secret'; objectId: string; narrowed: boolean };

/**
 * What an allow needs, read before any call: the App's id, a shared account
 * or a shared value and whether its audience is narrowed. `readAppAccess`
 * and `readSessionSharing` read the access list as the decider, so it is
 * extended, never replaced.
 */
export interface GrantLookups {
  readAppAccess: (appId: string) => Promise<{ mode: string; member_ids: string[]; group_ids: string[] } | null>;
  /** `keep`: the decider, when they do not own the session. A share never removes its editor (`sharingChangeKeepsEditorAccess`). */
  readSessionSharing: (sessionId: string) => Promise<{ sharing: SharingIntent; keep: string[] } | null>;
  audienceOf: (row: GrantRequestRow) => Promise<AudienceTarget | null>;
}

/** The audience grant that lets `principal` use one shared account or value. */
function audienceGrantCall(row: GrantRequestRow, target: AudienceTarget, principal: { type: 'user' | 'service_account'; id: string }): GrantCall {
  return {
    method: 'POST',
    path: `/v1/accounts/${row.accountId}/iam/assignments`,
    body: {
      principal_type: principal.type,
      principal_id: principal.id,
      role_key: 'agent-user',
      scope_type: 'project',
      scope_id: row.projectId,
      object_type: target.objectType,
      object_id: target.objectId,
    },
  };
}

/**
 * The call(s) an allow runs, in order, each with the decider's credential.
 * Most requests are one call. An agent's secret also joins the value's
 * audience when that is narrowed to others.
 */
export async function grantCallFor(row: GrantRequestRow, lookups: GrantLookups): Promise<GrantCall[] | GrantRefusal> {
  const base = `/v1/workspaces/${row.projectId}`;
  const folder = row.resourceType === 'folder' ? parseFolderResource(row.resourceId) : null;
  if (folder) {
    const principal = row.requesterType === 'agent' ? { principalType: 'agent', principalId: row.agentName ?? '' } : { principalType: 'user', principalId: row.requesterUserId ?? '' };
    return [{ method: 'PUT', path: `/v1/drives/${encodeURIComponent(folder.driveId)}/access`, body: { path: folder.path, ...principal, level: row.level } }];
  }
  if (row.requesterType === 'agent') return agentGrantCalls(row, base, lookups);
  const person = row.requesterUserId ?? '';
  switch (row.resourceType) {
    case 'agent':
      return [{ method: 'POST', path: `${base}/resource-grants`, body: { resource_type: 'agent', resource_id: row.resourceId, principal_type: 'member', principal_id: person } }];
    case 'role':
      return [{ method: 'PUT', path: `${base}/access/${encodeURIComponent(person)}`, body: { role: row.resourceId } }];
    case 'session': {
      const read = await lookups.readSessionSharing(row.resourceId);
      if (!read) return { error: 'This session is gone, or you may not open it', code: 'grant_resource_not_found' };
      if (read.sharing.mode === 'project') return { error: 'Everyone in the workspace may already open it', code: 'grant_already_held' };
      const shared = read.sharing.mode === 'members' ? read.sharing : null;
      return [{
        method: 'PUT',
        path: `${base}/sessions/${row.resourceId}/sharing`,
        body: { mode: 'members', memberIds: [...new Set([...(shared?.memberIds ?? []), ...read.keep, person])], groupIds: shared?.groupIds ?? [] },
      }];
    }
    case 'connector':
    case 'secret': {
      const target = await lookups.audienceOf(row);
      if (!target) return { error: `No shared ${row.resourceType === 'secret' ? 'secret' : 'account'} "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
      if (!target.narrowed) return { error: 'Everyone in the workspace may already use it', code: 'grant_already_held' };
      return [audienceGrantCall(row, target, { type: 'user', id: person })];
    }
    case 'app': {
      const appId = await appIdOf(row);
      if (!appId) return { error: `No App "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
      const access = await lookups.readAppAccess(appId);
      if (!access) return { error: 'You cannot change who opens this App', code: 'grant_not_allowed' };
      if (access.mode !== 'restricted') {
        return { error: `This App is ${access.mode}: make it restricted to add people one by one`, code: 'grant_app_mode' };
      }
      const members = [...new Set([...access.member_ids, person])];
      return [{ method: 'PATCH', path: `${base}/apps/${appId}/access`, body: { mode: 'restricted', member_ids: members, group_ids: access.group_ids } }];
    }
  }
  return { error: 'Kortix cannot grant this request', code: 'grant_unsupported' };
}

async function agentGrantCalls(row: GrantRequestRow, base: string, lookups: GrantLookups): Promise<GrantCall[] | GrantRefusal> {
  const agent = row.agentName ?? '';
  const sa = row.serviceAccountId;
  if (row.resourceType === 'secret') {
    // The secrets route writes the identifier out of a `*` list too: `*` never delivers an egress or broker value.
    const calls: GrantCall[] = [{ method: 'POST', path: `${base}/secrets/${encodeURIComponent(row.resourceId)}/grant`, body: { agent } }];
    const target = await lookups.audienceOf(row);
    if (target?.narrowed && sa) calls.push(audienceGrantCall(row, target, { type: 'service_account', id: sa }));
    return calls;
  }
  if (row.resourceType === 'connector' && isUuid(row.resourceId)) {
    // One shared account narrowed to others: the agent joins its audience.
    const target = await lookups.audienceOf(row);
    if (!target) return { error: `No shared account "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
    if (!sa) return { error: 'This agent has no service account to share the account with', code: 'grant_unsupported' };
    if (!target.narrowed) return { error: 'Every agent with the connector may already use it', code: 'grant_already_held' };
    return [audienceGrantCall(row, target, { type: 'service_account', id: sa })];
  }
  const kind = AGENT_LIST[row.resourceType as GrantResourceType];
  if (!kind) return { error: 'Kortix cannot grant this request', code: 'grant_unsupported' };
  return [{ method: 'POST', path: `${base}/agents/${encodeURIComponent(agent)}/grants`, body: { kind, item: row.resourceId } }];
}

async function appIdOf(row: GrantRequestRow): Promise<string | null> {
  const [app] = await db
    .select({ appId: apps.appId })
    .from(apps)
    .where(and(eq(apps.projectId, row.projectId), eq(apps.slug, row.resourceId), isNull(apps.deletedAt)))
    .limit(1);
  return app?.appId ?? null;
}

/**
 * The right a decider must hold to decide `row`, allow or deny: the right the
 * granting route checks. A folder is decided by whoever manages it (the
 * Drive's `grantable`), a session by whoever may change its sharing;
 * everything else by one workspace action.
 */
export function grantDecisionCheck(
  row: Pick<GrantRequestRow, 'requesterType' | 'resourceType' | 'resourceId'>,
): { kind: 'folder'; driveId: string; path: string } | { kind: 'session'; sessionId: string } | { kind: 'action'; actions: string[] } {
  const folder = row.resourceType === 'folder' ? parseFolderResource(row.resourceId) : null;
  if (folder) return { kind: 'folder', ...folder };
  if (row.resourceType === 'session') return { kind: 'session', sessionId: row.resourceId };
  if (row.requesterType === 'agent') {
    if (row.resourceType === 'secret') return { kind: 'action', actions: [AGENT_FILE_WRITE_OPERATION_ACTION, 'project.secret.read'] };
    if (row.resourceType === 'connector' && isUuid(row.resourceId)) return { kind: 'action', actions: ['project.connector.connections.manage'] };
    // A Kortix permission: nobody grants what they lack themselves.
    if (row.resourceType === 'permission') return { kind: 'action', actions: [AGENT_FILE_WRITE_OPERATION_ACTION, row.resourceId] };
    return { kind: 'action', actions: [AGENT_FILE_WRITE_OPERATION_ACTION] };
  }
  if (row.resourceType === 'connector') return { kind: 'action', actions: ['project.connector.connections.manage'] };
  if (row.resourceType === 'secret') return { kind: 'action', actions: ['project.secret.write'] };
  return { kind: 'action', actions: ['project.members.manage'] };
}

/** The message the agent reads when its request is decided. */
export function renderGrantDecision(row: GrantRequestRow, decision: 'allow' | 'deny', outcome: 'granted' | 'held' | null): string {
  const what = row.resourceType === 'folder' ? `${row.level} access to ${parseFolderResource(row.resourceId)?.path ?? row.resourceId}` : `the ${row.resourceType} ${row.resourceId}`;
  if (decision === 'deny') return `Your request for ${what} was denied. Do not retry it; tell the person what you could not do.`;
  if (outcome === 'held') return `Your request for ${what} was approved and waits for a config review before it takes effect.`;
  // A config release applies between turns (harness/pi/config-release.ts): skills, commands, extensions and tools load then.
  if (['skill', 'command', 'extension', 'tool'].includes(row.resourceType)) {
    return `Your request for ${what} was approved. It loads when this turn ends: use it from your next turn.`;
  }
  return `Your request for ${what} was approved. You have it now: retry what needed it.`;
}

/** What deciding a request did: the HTTP status to answer and its body. */
export type GrantDecision = { status: number; body: Record<string, unknown> };

/**
 * Decide `row` as the person whose credential `credentialHeaders` carries.
 * `mayDecide` is the caller's answer to `grantDecisionCheck`: a deny needs
 * the same right as an allow. An allow runs the granting route(s) in this
 * process with that credential: a route's own refusal (403, 404, 409) is the
 * answer and the request stays open. The asking session hears the decision.
 */
export async function decideGrantRequest(input: {
  row: GrantRequestRow;
  decision: 'allow' | 'deny';
  decidedBy: string;
  credentialHeaders: Record<string, string>;
  mayDecide: () => Promise<boolean>;
  /** False: record only, wake no session. */
  deliver?: boolean;
}): Promise<GrantDecision> {
  const { row, decision } = input;
  if (row.decidedAt) return { status: 409, body: { error: 'This request was already decided', code: 'ALREADY_DECIDED' } };
  if (!(await input.mayDecide())) {
    return { status: 403, body: { error: 'Only a person who may grant this decides it.', code: 'grant_decider_not_allowed', request_id: row.id } };
  }
  let outcome: 'granted' | 'held' | null = null;
  const granted: unknown[] = [];
  if (decision === 'allow') {
    const calls = await grantCallFor(row, {
      readAppAccess: async (appId) => {
        const read = await routeCall({ method: 'GET', path: `/v1/workspaces/${row.projectId}/apps/${appId}/access` }, input.credentialHeaders);
        return read.status === 200 ? (read.body as { mode: string; member_ids: string[]; group_ids: string[] }) : null;
      },
      readSessionSharing: async (sessionId) => {
        const read = await routeCall({ method: 'GET', path: `/v1/workspaces/${row.projectId}/sessions/${sessionId}` }, input.credentialHeaders);
        if (read.status !== 200) return null;
        const session = read.body as { sharing: SharingIntent; is_owner: boolean };
        return { sharing: session.sharing, keep: session.is_owner ? [] : [input.decidedBy] };
      },
      audienceOf,
    });
    if ('error' in calls && calls.code !== 'grant_already_held') {
      return { status: calls.code === 'grant_resource_not_found' ? 404 : 409, body: { ...calls, request_id: row.id } };
    }
    for (const call of 'error' in calls ? [] : calls) {
      const answer = await routeCall(call, input.credentialHeaders);
      if (answer.status !== 200 && answer.status !== 201 && answer.status !== 202) {
        // The granting route refused this person: they may not grant it. The request stays open for someone who may.
        return { status: answer.status, body: { ...(answer.body as Record<string, unknown>), request_id: row.id } };
      }
      if (answer.status === 202) outcome = 'held';
      granted.push(answer.body);
    }
    outcome ??= 'granted';
  }
  if (!(await recordGrantDecision(row.id, decision, input.decidedBy))) {
    return { status: 409, body: { error: 'This request was already decided', code: 'ALREADY_DECIDED' } };
  }
  const delivery = row.sessionId && input.deliver !== false ? await deliverDecision(row, decision, outcome, input.decidedBy) : 'none';
  return { status: 200, body: { ok: true, request_id: row.id, decision, outcome, delivery, grant: granted.length === 1 ? granted[0] : granted } };
}

/** The shared account or shared value a request names, and whether its audience is narrowed. */
async function audienceOf(row: GrantRequestRow): Promise<AudienceTarget | null> {
  let objectId: string | null = null;
  if (row.resourceType === 'connector' && isUuid(row.resourceId)) {
    const [connection] = await db
      .select({ id: connectorConnections.connectionId })
      .from(connectorConnections)
      .where(and(eq(connectorConnections.projectId, row.projectId), eq(connectorConnections.connectionId, row.resourceId), eq(connectorConnections.ownerType, 'project')))
      .limit(1);
    objectId = connection?.id ?? null;
  } else if (row.resourceType === 'secret') {
    const [secret] = await db
      .select({ id: projectSecrets.secretId })
      .from(projectSecrets)
      .where(and(eq(projectSecrets.projectId, row.projectId), sql`upper(${projectSecrets.identifier}) = upper(${row.resourceId})`, isNull(projectSecrets.ownerUserId)))
      .limit(1);
    objectId = secret?.id ?? null;
  }
  if (!objectId) return null;
  const objectType = row.resourceType === 'secret' ? 'secret' : 'connection';
  const grants = (await loadObjectGrants(row.projectId, objectType)).get(objectId) ?? [];
  return { objectType, objectId, narrowed: grants.length > 0 && !grants.some((grant) => grant.principalType === 'project') };
}

/**
 * Null when the resource a new request names exists; else the 404 body. An
 * App, a shared account and a secret are checked here, so a request for
 * nothing never reaches a person.
 */
export async function grantRequestTargetError(target: Pick<GrantRequestRow, 'projectId' | 'requesterType' | 'resourceType' | 'resourceId'>): Promise<GrantRefusal | null> {
  const row = target as GrantRequestRow;
  if (row.resourceType === 'app' && !(await appIdOf(row))) return { error: `No App "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
  if (row.resourceType === 'secret' || (row.resourceType === 'connector' && isUuid(row.resourceId))) {
    if (!(await audienceOf(row))) {
      return { error: `No shared ${row.resourceType === 'secret' ? 'secret' : 'account'} "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
    }
  }
  return null;
}

/**
 * Null when an agent's list could take `item`; else why not. The allow
 * widens the list (`widenAgentGrantV2`) and the config must still validate:
 * a skill, command or extension the workspace does not register, or a
 * permission no agent may hold, is refused when asked, not left open.
 */
export function agentListRequestError(
  manifest: ParsedManifest | null,
  agentName: string,
  resourceType: GrantResourceType,
  item: string,
): string | null {
  const kind = AGENT_LIST[resourceType];
  if (!kind || !manifest) return null;
  const applied = widenAgentGrantV2(structuredClone(manifest), agentName, kind, kind === 'connectors' ? canonicalConnectorAlias(item) : item);
  if (!applied.ok) return applied.notFound ? null : applied.error;
  if (applied.alreadyGranted) return null;
  const problem = extractAgents({ ...manifest, raw: applied.raw }).errors.find((e) => e.name === agentName);
  return problem ? problem.error : null;
}

/** Whether the person whose credential this is manages a Drive folder (its access answers `grantable`). */
export async function folderGrantable(driveId: string, path: string, credentialHeaders: Record<string, string>): Promise<boolean> {
  const read = await routeCall({ method: 'GET', path: `/v1/drives/${encodeURIComponent(driveId)}/access?path=${encodeURIComponent(path)}` }, credentialHeaders);
  return read.status === 200 && (read.body as { grantable?: unknown }).grantable === true;
}

/** Run one API route in this process with a person's credential. */
async function routeCall(call: GrantCall, credentialHeaders: Record<string, string>): Promise<{ status: number; body: unknown }> {
  // The request `app.request(call.path, …)` builds: every call path starts with `/v1/`.
  const response = await requestInProcess(new Request(`http://localhost${call.path}`, {
    method: call.method,
    headers: { ...credentialHeaders, ...(call.body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  }));
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text.slice(0, 500) };
  }
  return { status: response.status, body };
}

async function deliverDecision(row: GrantRequestRow, decision: 'allow' | 'deny', outcome: 'granted' | 'held' | null, decidedBy: string): Promise<string> {
  const { deliverThroughQueue } = await import('../session-lifecycle');
  const text = renderGrantDecision(row, decision, outcome);
  return deliverThroughQueue(
    {
      source: 'ui',
      idempotencyKey: `grant:${row.id}`,
      sessionId: row.sessionId!,
      text,
      parts: [{ type: 'text', text, synthetic: true }],
      userId: decidedBy,
      checkSenderAgent: true,
    },
    { wait: false },
  ).catch(() => 'failed' as const);
}
