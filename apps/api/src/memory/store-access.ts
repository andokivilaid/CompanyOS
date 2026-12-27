import type { MemoryStore } from '@kortix/api-contract';
import { accountTokens, projectSessions, projectSpaces, readStoredAgentGrant, sessionSandboxes } from '@kortix/db';
import { SLUG_RE } from '@kortix/manifest-schema';
import { canonicalAgentName } from '@kortix/shared';
import { slackChannelIsDm } from '../channels/slack/util';
import { config } from '../config';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { driveStateOf, projectFolderLive, workspaceFolderOf } from '../drives/project-folder';
import { ensurePersonalFolder, ensureProjectDrive, findProjectDrive, listFolderGrants, memberPersonalFolder, type DriveRow } from '../drives/service';
import { sessionIsPersonsAlone, OUTSIDE_SENDER_SOURCES } from '../drives/session-reach';
import { actorForToken, actorForUser, type Actor, authorize, PROJECT_ACTIONS } from '../iam';
import { actingTokenBinding } from '../iam/actor';
import { agentListAllows } from '../iam/agent-scope';
import { membershipRow } from '../iam/membership-read';
import { curatedMemoryRights } from '../iam/path-access';
import { activeTurnAuthorityPredicate } from '../projects/surface';
import { db } from '../shared/db';
import { assertFilesOn, MemoryError, notFound, type Project, WORKSPACE_MEMORY_LAYER_KEY } from './layers';
import type { StoreLayer } from './stores';
import { volumeOps } from './volume-ops';

type Session = { id: string; agent: string | null; owner: string | null; channel: boolean; external: boolean; origin: string };
export type StoreCaller = { actor: Actor; session: Session | null; agent: string | null; person: string | null };
const FILE_READ = PROJECT_ACTIONS.PROJECT_FILE_READ;
const MEMORY_WRITE = PROJECT_ACTIONS.PROJECT_MEMORY_WRITE;

export async function memorySession(projectId: string, sessionId: string): Promise<Session | null> {
  const [row] = await db.select({
    owner: projectSessions.createdBy,
    agent: projectSessions.agentName,
    origin: projectSessions.origin,
    kind: projectSpaces.kind,
    source: sql<string | null>`${projectSessions.metadata}->>'source'`,
    slackChannel: sql<string | null>`${projectSessions.metadata}->'slack'->>'channel'`,
    teamsOneToOne: sql<boolean>`${projectSessions.metadata}->'teams'->'personal' = 'true'::jsonb`,
  }).from(projectSessions)
    .leftJoin(projectSpaces, and(eq(projectSpaces.spaceId, projectSessions.spaceId), eq(projectSpaces.projectId, projectSessions.projectId)))
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId))).limit(1);
  if (!row) return null;
  const external = row.source === 'slack' ? !config.SLACK_REQUIRE_USER_IDENTITY || !slackChannelIsDm(row.slackChannel ?? '')
    : row.source === 'teams' ? !config.TEAMS_REQUIRE_USER_IDENTITY || row.teamsOneToOne !== true
    : row.source === 'bot' || (OUTSIDE_SENDER_SOURCES as readonly string[]).includes(row.source ?? '');
  return { id: sessionId, agent: canonicalAgentName(row.agent), owner: row.owner, channel: row.kind === 'channel', external, origin: row.origin };
}

/** A valid bound bearer is not sufficient after its turn has ended. */
async function memoryTurnActive(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ active: activeTurnAuthorityPredicate() }).from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.sessionId, sessionId), inArray(sessionSandboxes.status, ['provisioning', 'active']))).limit(1);
  return row?.active === true;
}

/** Backend/API-key launches have no person for memory, even if a generic mint
 * borrowed the key owner's identity for a different surface. */
export const memoryBoundPerson = (session: Session, userId: string, bound: string | null): string | null =>
  session.origin === 'user' && bound === userId ? bound : null;

/** The latest active token has the current server-bound person. Never substitute the orchestration user. */
export async function memoryTurnCaller(project: Project, sessionId: string): Promise<StoreCaller | null> {
  const [session, [token]] = await Promise.all([
    memorySession(project.projectId, sessionId),
    db.select({
      tokenId: accountTokens.tokenId, userId: accountTokens.userId, projectId: accountTokens.projectId,
      agentGrant: accountTokens.agentGrant, onBehalfOfUserId: accountTokens.onBehalfOfUserId,
      serviceAccountId: accountTokens.serviceAccountId, scopes: accountTokens.scopes,
    }).from(accountTokens).where(and(eq(accountTokens.sessionId, sessionId), eq(accountTokens.projectId, project.projectId),
      eq(accountTokens.accountId, project.accountId), eq(accountTokens.status, 'active'), isNull(accountTokens.revokedAt),
      or(isNull(accountTokens.expiresAt), gt(accountTokens.expiresAt, new Date())))).orderBy(desc(accountTokens.createdAt)).limit(1),
  ]);
  if (!session || !token) return null;
  const actor = await actorForToken(token.userId, project.accountId, token.tokenId, { sessionId, known: { ...token, sessionId, agentGrant: readStoredAgentGrant(token.agentGrant) } });
  return { actor, session, agent: session.agent ?? canonicalAgentName(readStoredAgentGrant(token.agentGrant)?.agent) ?? null,
    person: memoryBoundPerson(session, token.userId, token.onBehalfOfUserId) };
}

/** The workspace and agent stores share the project-folder boundary, not the sandbox's push bit. */
async function sharedRights(project: Project, caller: StoreCaller): Promise<{ read: boolean; write: boolean }> {
  const { actor, session, person } = caller;
  const resource = { type: 'project' as const, id: project.projectId };
  const delegated = session && person ? actorForUser(person, actor.accountId, actor.ctx) : null;
  const may = async (target: Actor, action: string) => (await authorize(target, action, resource)).allowed;
  if (delegated) {
    return curatedMemoryRights(async (action) => (await Promise.all([may(actor, action), may(delegated, action)])).every(Boolean));
  }
  if (person) return curatedMemoryRights((action) => may(actor, action));
  const grant = actor.credential.kind === 'agent_session' ? actor.credential.agentGrant : null;
  const [read, write] = await Promise.all([may(actor, FILE_READ), grant && agentListAllows(grant, MEMORY_WRITE) ? may(actor, MEMORY_WRITE) : false]);
  return { read, write: read && write };
}

/** Where the workspace's shared pages are now (`/Memory` with one tree), and whether they can be used yet. */
function sharedFolders(project: Project): { wiki: string; agents: string; ready: boolean } {
  const state = driveStateOf(project.metadata);
  const wiki = workspaceFolderOf(state).memory;
  return { wiki, agents: `${wiki}/agents`, ready: projectFolderLive(state) };
}

/** The wiki's layer, or one agent's. */
export function sharedLayer(project: Project, drive: DriveRow, agent: string | null, mayWrite: boolean): StoreLayer {
  const { wiki, agents, ready } = sharedFolders(project);
  return {
    projectId: project.projectId, drive, store: agent ? 'agent' : 'workspace', agent, personal: 'none', key: agent ? `memory-agent:${agent}` : WORKSPACE_MEMORY_LAYER_KEY,
    name: agent ?? 'Workspace wiki', scope: 'company', spaceId: null, agentFolder: null, isDefault: false,
    root: agent ? `${agents}/${agent}` : wiki, skip: agent ? [] : [agents],
    notImported: !ready, readOnly: !ready, canWrite: ready && mayWrite,
  };
}

/** A person's layer in their own folder. */
export const personLayer = (project: Project, drive: DriveRow, folder: string, personal: 'private' | 'shared'): StoreLayer => ({
  store: 'me', agent: null, personal, projectId: project.projectId, drive,
  key: 'memory-me', scope: 'dm', spaceId: null, name: 'Only me', root: `${folder}/Memory`,
  agentFolder: null, skip: [], canWrite: true, readOnly: false, isDefault: false,
});

/** Resolve roots once per request. Turn assembly never provisions a folder or volume. */
export async function storeAccess(project: Project, caller: StoreCaller, mode: 'api' | 'turn') {
  assertFilesOn(project);
  if (!volumeOps().available()) throw new MemoryError(503, 'drive_storage_unavailable', 'Drive storage is not available.');
  const drive = await (mode === 'api' ? ensureProjectDrive(project.accountId, project.projectId) : findProjectDrive(project.projectId));
  if (!drive) throw notFound();
  let shared: ReturnType<typeof sharedRights> | undefined;
  const forShared = () => shared ??= sharedRights(project, caller);
  const { agents, ready } = sharedFolders(project);

  const resolve = async (store: MemoryStore, requestedAgent?: string): Promise<StoreLayer> => {
    if (store === 'me') return personStore(drive, caller, project, mode);
    const rights = await forShared();
    if (!rights.read) throw notFound();
    const agent = store === 'agent' ? canonicalAgentName(requestedAgent ?? caller.agent) : null;
    if (store === 'agent' && (!agent || !SLUG_RE.test(agent))) throw notFound();
    return sharedLayer(project, drive, agent, rights.write);
  };
  const agentNames = async () => {
    if (!ready || !(await forShared()).read) return [];
    const files = await volumeOps().list(drive, agents);
    return Array.from(new Set(files.flatMap((file) => {
      const name = file.path.startsWith(`${agents}/`) ? file.path.slice(agents.length + 1).split('/')[0] : undefined;
      return name && SLUG_RE.test(name) ? [name] : [];
    })));
  };
  return { resolve, agentNames };
}

async function personStore(drive: DriveRow, caller: StoreCaller, project: Project, mode: 'api' | 'turn'): Promise<StoreLayer> {
  const { person, session } = caller;
  if (!person) throw notFound();
  if (caller.actor.credential.kind === 'pat' && (await actingTokenBinding(caller.actor)).binding?.scopes) throw notFound();
  if (session && mode === 'api' && !(await memoryTurnActive(session.id))) throw notFound();
  const [grants, only] = await Promise.all([
    listFolderGrants(drive),
    session && !session.channel && !session.external && session.owner === person ? sessionIsPersonsAlone(db, session.id, person) : !session,
  ]);
  // Only a signed-in person may allocate their home on an API call.
  const folder = !session && mode === 'api' && (await membershipRow(project.accountId, person)).length > 0
    ? await ensurePersonalFolder(drive, person, grants)
    : await memberPersonalFolder(drive, grants, person);
  if (!folder) throw notFound();
  return personLayer(project, drive, folder, only ? 'private' : 'shared');
}
