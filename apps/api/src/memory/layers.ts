/**
 * Memory layers: one Drive folder each. No row is stored.
 *
 * | Key          | Folder                               | Who reads it        |
 * |--------------|--------------------------------------|---------------------|
 * | a channel id | `/Company/Channels/<slug>/Memory`    | project admins, and agents granted it (nothing is shared with every member) |
 * | a private channel id | `/Channels/<space_id>/Memory` | the channel's members only |
 * | a DM id      | `/Users/<owner>/Memory`, agent folder `Memory/<agent>` first | the DM owner only |
 * | `mykortix`   | the viewer's own `/Users/<viewer>/Memory/mykortix` | the viewer only     |
 * | a Space (session group) id | `/Spaces/<group_id>/Memory` | the people who see the Space (`canSeeGroup`), flag `session_groups` on |
 * | `bot:<bot_id>` | `/Bots/<bot_id>/Memory` | everyone who sees the Bot; written by the people who configure it, flag `kortix_v2_ux` on |
 * | `bot:<bot_id>:me` | `/Users/<viewer>/Memory/bots/<bot_id>` | the viewer only, while they see the Bot |
 * | `agent:<slug>` | `/Agents/<slug>/Memory`; with `memory_v2` on, `agents/<slug>` in the workspace's Memory folder | whoever reads the agent's folder: the people who may use the agent; written by its owner and agent writers (with `memory_v2`: whoever reads and writes workspace memory), flag `kortix_v2_ux` on |
 * | `company`    | the project folder's `/Project/Memory`, flag `config_volume` on | whoever reads the project folder; written by whoever writes it. With `config_one_tree` on: `/Memory`, the same people |
 *
 * Read and write rights are the Drive folder rights (`driveSubjectFor`), so a
 * narrower grant made in Files holds here too. A private channel is first
 * checked against membership (`canSeeSpace`): anyone else, a project manager
 * included, gets 404. An archived channel is read-only. A Space is checked
 * the same way (`canSeeGroup`): its layer has `scope: 'channel'` and
 * `space_id: null` (the scope union is public SDK surface, so a Space reuses
 * the channel scope); `driveSubjectFor` grants `write` on `/Spaces/<id>` to
 * everyone who sees it, so they may all write its memory. A Bot layer takes
 * its rights from the Bot (projects/lib/bots/memory.ts), not from Drive
 * grants: no grant names `/Bots`. Its scope is `channel` (shared) or `dm`
 * (the viewer's own), with `space_id: null`.
 *
 * Workspace memory (Config Volume Plan P6.2) is the layer `company` (scope
 * `company`, `space_id: null`): with the flag `config_volume` off it is 404,
 * as it has been since nothing was shared with the whole project. With the
 * flag on it is the project folder's `Memory/` (drives/project-folder.ts),
 * read and written as pages like every other layer, with the project
 * folder's rights: the grant `driveSubjectFor` computes from the viewer's
 * project rights (`Viewer.projectRights`), never the admin rule or a stored
 * grant. Until the import made the project folder it lists no page and
 * refuses every write (409 `project_folder_not_imported`): a file written
 * there first would make the import refuse `project_folder_taken`.
 */
import { MEMORY_DIR_NAME } from '../drives/folders';
import { folderAccessAtLeast } from '../drives/folders';
import { projectPrimaryAgents } from '../drives/agent-drives';
import { agentMemoryRoot } from '../drives/agent-folder';
import { agentFolderEligible } from '../drives/folders';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { pathLevel } from '../iam/path-access';
import { driveStateOf, personProjectFolderLevel, projectDriveState, projectFolderLive, type ProjectFolderRight, workspaceFolderOf } from '../drives/project-folder';
import { type DriveCaller, type DriveRow, driveSubjectFor, ensureProjectDrive, personalFolderFor } from '../drives/service';
import { driveStorageAvailable } from '../drives/volumes';
import { projectSessionGroups, projectSessions, projectSpaces } from '@kortix/db';
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import { hasAccountSessionOversight } from '../iam/session-oversight';
import { canSeeGroup, groupMemberIds } from '../shared/session-group-access';
import { botMemoryLayer, parseBotMemoryLayerKey, resolveUserIdentities } from '../projects/surface';
import { MY_KORTIX_AGENT_NAME, sessionGroupDriveFolder, spaceDriveFolders } from '@kortix/shared';
import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';
import { hiddenSpaceIds } from '../shared/space-access';
import { AGENT_MEMORY_LAYER_KEY_RE, MY_KORTIX_MEMORY_LAYER_KEY, type MemoryLayerScope } from '@kortix/api-contract';
import { volumeOps } from './volume-ops';

/** A refusal with its HTTP status and machine code; the route answers `{error, code, ...extra}`. */
export class MemoryError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 503,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }

  get body(): { error: string; code: string } & Record<string, unknown> {
    return { ...this.extra, error: this.message, code: this.code };
  }
}

export const notFound = () => new MemoryError(404, 'memory_not_found', 'Memory not found.');

/** The `mykortix` layer's name, as the Memory screen shows it. */
export const MY_KORTIX_DISPLAY_NAME = 'My Kortix';

/** The layer key of workspace memory: the project folder's `Memory/` (flag `config_volume`). */
export const WORKSPACE_MEMORY_LAYER_KEY = 'company';

/** The workspace layer's name, as the turn list and search show it. */
export const WORKSPACE_MEMORY_DISPLAY_NAME = 'Workspace';


/** Who asks: a person, and their project rights (`session`: a member; `write`: an admin). */
export interface Viewer {
  userId: string;
  may: (action: 'session' | 'write') => Promise<boolean>;
  /**
   * The person's repository rights the project folder follows (the request's
   * own credential). Absent: the viewer never reaches workspace memory.
   */
  projectRights?: (action: ProjectFolderRight) => Promise<boolean>;
  /**
   * The agents the person may use, and which of them they may write (the
   * request's own credential, drives/agent-drives.ts). Read only for an
   * agent's own memory (`agent:<slug>`). Absent: only an owner or an admin
   * reaches one.
   */
  agents?: {
    usable: (opts?: { person?: boolean }) => Promise<readonly string[]>;
    writable: (agents: readonly string[]) => Promise<readonly string[]>;
  };
}

export interface Project {
  projectId: string;
  accountId: string;
  metadata: unknown;
}

export interface Layer {
  /** `company` or the space id. */
  key: string;
  scope: MemoryLayerScope;
  spaceId: string | null;
  /** "Company", "#marketing", or the DM's agent. */
  name: string;
  projectId: string;
  drive: DriveRow;
  /** The layer folder, a Drive path. */
  root: string;
  /** A DM's agent folder (inside `root`); null for others. */
  agentFolder: string | null;
  /** Folders inside `root` that belong to another layer (the owner's other DM agents). */
  skip: string[];
  readOnly: boolean;
  canWrite: boolean;
  /** The project's `#general`: a write there completes a Get started row. */
  isDefault: boolean;
  /** Workspace memory before the import made the project folder: no page, no write. */
  notImported?: boolean;
}

/** 403 `feature_disabled` where the platform stores no Drive (no Platinum): every memory route answers it first. */
export function assertFilesOn(_project: Project): void {
  if (!driveStorageAvailable()) {
    throw new MemoryError(403, 'feature_disabled', 'Memory lives in the Drive, and this Kortix stores no Drive.', { feature: 'drives' });
  }
}

// One driveSubjectFor per request and viewer: a search resolves several layers.
const callers = new WeakMap<Viewer, Promise<{ drive: DriveRow; caller: DriveCaller }>>();

/** The project drive and the viewer's folder rights on it. 403 with Drive off, 503 without storage. */
function driveCallerOf(project: Project, viewer: Viewer): Promise<{ drive: DriveRow; caller: DriveCaller }> {
  let memo = callers.get(viewer);
  if (!memo) {
    memo = (async () => {
      assertFilesOn(project);
      if (!volumeOps().available()) throw new MemoryError(503, 'drive_storage_unavailable', 'Drive storage is not available.');
      const drive = await ensureProjectDrive(project.accountId, project.projectId);
      return { drive, caller: await driveSubjectFor(drive, viewer.userId, viewer.may, null, false, undefined, viewer.projectRights) };
    })();
    callers.set(viewer, memo);
  }
  return memo;
}

const SPACE_COLUMNS = {
  spaceId: projectSpaces.spaceId,
  kind: projectSpaces.kind,
  slug: projectSpaces.slug,
  dmUserId: projectSpaces.dmUserId,
  dmAgentName: projectSpaces.dmAgentName,
  archivedAt: projectSpaces.archivedAt,
  isDefault: projectSpaces.isDefault,
  visibility: projectSpaces.visibility,
};

/** The DM agents of `userId` in the project, by space id. */
export async function dmAgentsOf(projectId: string, userId: string) {
  return db
    .select({ spaceId: projectSpaces.spaceId, agent: projectSpaces.dmAgentName, createdAt: projectSpaces.createdAt })
    .from(projectSpaces)
    .where(and(eq(projectSpaces.projectId, projectId), eq(projectSpaces.kind, 'dm'), eq(projectSpaces.dmUserId, userId)));
}

/** The layer of a route key; 404 for anything the viewer may not read. */
export async function resolveLayer(project: Project, key: string, viewer: Viewer): Promise<Layer> {
  if (parseBotMemoryLayerKey(key)) return resolveBotLayer(project, key, viewer);
  if (key === WORKSPACE_MEMORY_LAYER_KEY) return resolveWorkspaceLayer(project, viewer);
  const agent = AGENT_MEMORY_LAYER_KEY_RE.exec(key)?.[1];
  if (agent) return resolveAgentLayer(project, agent, key, viewer);
  if (key !== MY_KORTIX_MEMORY_LAYER_KEY && !isUuid(key)) throw notFound();
  const { drive, caller } = await driveCallerOf(project, viewer);
  const base = { key, projectId: project.projectId, drive, agentFolder: null as string | null, skip: [] as string[], isDefault: false };
  let layer: Omit<Layer, 'canWrite'>;
  if (key === MY_KORTIX_MEMORY_LAYER_KEY) {
    // The viewer's own My Kortix folder: no space row, no other person's.
    const personal = personalFolderFor(caller.grants, viewer.userId) ?? caller.personalFolder;
    const root = spaceDriveFolders('dm', MY_KORTIX_AGENT_NAME, personal)?.memory;
    if (!root) throw notFound();
    layer = { ...base, scope: 'dm', spaceId: null, name: MY_KORTIX_DISPLAY_NAME, root, readOnly: false };
  } else {
    const [space] = await db
      .select(SPACE_COLUMNS)
      .from(projectSpaces)
      .where(
        and(
          eq(projectSpaces.projectId, project.projectId),
          eq(projectSpaces.spaceId, key),
          or(eq(projectSpaces.kind, 'channel'), eq(projectSpaces.dmUserId, viewer.userId)),
        ),
      )
      .limit(1);
    if (!space) {
      // Not a channel or DM: a Space (session group) of the project, or nothing.
      const group = await spaceGroupLayer(project, key, viewer);
      if (!group) throw notFound();
      layer = { ...base, ...group };
    } else if (space.visibility === 'private' && (await hiddenSpaceIds(project.projectId, viewer.userId, null)).has(key)) {
      // Memory routes refuse session tokens (`withMemoryCaller`): the viewer is a person.
      throw notFound();
    } else if (space.kind === 'channel') {
      const folders = space.slug ? spaceDriveFolders('channel', space.slug, null, space.visibility === 'private' ? key : null) : null;
      if (!folders) throw notFound();
      layer = { ...base, scope: 'channel', spaceId: key, name: `#${space.slug}`, root: folders.memory, readOnly: space.archivedAt !== null, isDefault: space.isDefault };
    } else {
      const personal = personalFolderFor(caller.grants, viewer.userId) ?? caller.personalFolder;
      const agent = space.dmAgentName ?? '';
      const others = (await dmAgentsOf(project.projectId, viewer.userId)).filter((dm) => dm.spaceId !== key && dm.agent);
      layer = {
        ...base,
        scope: 'dm',
        spaceId: key,
        name: agent || 'Direct message',
        root: `${personal}/${MEMORY_DIR_NAME}`,
        agentFolder: spaceDriveFolders('dm', agent, personal)?.memory ?? null,
        skip: others.flatMap((dm) => spaceDriveFolders('dm', dm.agent!, personal)?.memory ?? []),
        readOnly: space.archivedAt !== null,
      };
    }
  }
  const access = pathLevel({ files: { grants: caller.grants, subject: caller.subject } }, 'files', layer.root);
  if (!folderAccessAtLeast(access, 'read')) throw notFound();
  return { ...layer, canWrite: !layer.readOnly && folderAccessAtLeast(access, 'write') };
}

/**
 * Workspace memory (`company`): 404 with the flag `config_volume` off, or for
 * a viewer who may not read the project folder. Its rights are the project
 * folder's (`pathLevel` over the grant `driveSubjectFor` computes); before
 * the import made the folder, the same rights decide who reads the empty layer.
 */
async function resolveWorkspaceLayer(project: Project, viewer: Viewer): Promise<Layer> {
  const state = await projectDriveState(project.projectId);
  if (!state.configVolume) throw notFound();
  const { drive, caller } = await driveCallerOf(project, viewer);
  const layer = {
    key: WORKSPACE_MEMORY_LAYER_KEY,
    scope: 'company' as const,
    spaceId: null,
    name: WORKSPACE_MEMORY_DISPLAY_NAME,
    projectId: project.projectId,
    drive,
    root: workspaceFolderOf(state).memory,
    agentFolder: null,
    skip: [],
    isDefault: false,
  };
  if (!projectFolderLive(state)) {
    // No folder grant exists yet (the folder is not live), and the admin rule must not open it: the person's rights decide alone.
    const level = viewer.projectRights ? await personProjectFolderLevel(viewer.projectRights) : null;
    if (!level) throw notFound();
    return { ...layer, readOnly: true, canWrite: false, notImported: true };
  }
  const access = pathLevel({ files: { grants: caller.grants, subject: caller.subject } }, 'files', layer.root);
  if (!folderAccessAtLeast(access, 'read')) throw notFound();
  return { ...layer, readOnly: false, canWrite: folderAccessAtLeast(access, 'write') };
}

/** The viewer's Drive rights with the folders of the agents they may use; the other layers never widen by them. */
async function agentCallerOf(project: Project, viewer: Viewer): Promise<{ drive: DriveRow; caller: DriveCaller }> {
  const { drive } = await driveCallerOf(project, viewer);
  const { agents } = viewer;
  return { drive, caller: await driveSubjectFor(drive, viewer.userId, viewer.may, null, false, agents?.usable, viewer.projectRights, agents?.writable) };
}

/** An agent's memory: 404 with `kortix_v2_ux` off, for an agent with no folder of its own, and for a viewer who may not read that folder. */
async function resolveAgentLayer(project: Project, slug: string, key: string, viewer: Viewer): Promise<Layer> {
  if (!resolveFeatureFlag(project.metadata, 'kortix_v2_ux')) throw notFound();
  if (!agentFolderEligible(slug, await projectPrimaryAgents(project.projectId))) throw notFound();
  const { drive, caller } = await agentCallerOf(project, viewer);
  const v2 = resolveFeatureFlag(project.metadata, 'memory_v2');
  // With `memory_v2` the pages wait for the workspace folder, as the store does (`sharedLayer`).
  const waits = v2 && !projectFolderLive(driveStateOf(project.metadata));
  const root = agentMemoryRoot(project.metadata, slug);
  const access = pathLevel({ files: { grants: caller.grants, subject: caller.subject } }, 'files', root);
  if (!folderAccessAtLeast(access, 'read')) throw notFound();
  return {
    key,
    scope: 'channel',
    spaceId: null,
    name: slug,
    projectId: project.projectId,
    drive,
    root,
    agentFolder: null,
    skip: [],
    readOnly: waits,
    notImported: waits,
    canWrite: !waits && folderAccessAtLeast(access, 'write'),
    isDefault: false,
  };
}

/** A Bot's layer (`bot:<id>`, `bot:<id>:me`): 404 unless the viewer sees the Bot. */
async function resolveBotLayer(project: Project, key: string, viewer: Viewer): Promise<Layer> {
  const { drive, caller } = await driveCallerOf(project, viewer);
  // The same fallback as the Bot's `memory_paths.mine` (bots/context.ts `personalFolderOf`).
  const personalFolder = personalFolderFor(caller.grants, viewer.userId) ?? caller.personalFolder ?? `/Users/${viewer.userId}`;
  const bot = await botMemoryLayer(project.projectId, key, {
    userId: viewer.userId,
    isAdmin: () => viewer.may('write'),
    accountId: project.accountId,
    personalFolder,
  });
  if (!bot) throw notFound();
  return {
    key,
    scope: bot.scope === 'bot' ? 'channel' : 'dm',
    spaceId: null,
    name: bot.name,
    projectId: project.projectId,
    drive,
    root: bot.root,
    agentFolder: null,
    skip: [],
    readOnly: bot.readOnly,
    canWrite: bot.canWrite,
    isDefault: false,
  };
}

/**
 * A Space's (session group's) memory layer fields, or null when `key` is no
 * group of the project, the `session_groups` flag is off, or the viewer does
 * not see the group (`canSeeGroup`: a non-member gets 404; an owner or admin
 * under session oversight sees it, as the Drive folder grants do).
 */
async function spaceGroupLayer(
  project: Project,
  key: string,
  viewer: Viewer,
): Promise<Pick<Layer, 'scope' | 'spaceId' | 'name' | 'root' | 'readOnly'> | null> {
  const [group] = await db
    .select({ groupId: projectSessionGroups.groupId, name: projectSessionGroups.name, visibility: projectSessionGroups.visibility, createdBy: projectSessionGroups.createdBy })
    .from(projectSessionGroups)
    .where(and(eq(projectSessionGroups.projectId, project.projectId), eq(projectSessionGroups.groupId, key)))
    .limit(1);
  if (!group || !(await projectFeatureFlagEnabled(project.projectId, 'session_groups'))) return null;
  const members = (await groupMemberIds([group.groupId])).get(group.groupId) ?? [];
  // Oversight is asked only when nothing else lets the viewer see the group.
  const seenWithout = canSeeGroup(group, members, { userId: viewer.userId, oversight: false });
  const oversight = !seenWithout && (await hasAccountSessionOversight(viewer.userId, project.accountId).catch(() => false));
  if (!canSeeGroup(group, members, { userId: viewer.userId, oversight })) return null;
  const folder = sessionGroupDriveFolder(group.groupId);
  if (!folder) return null;
  return { scope: 'channel', spaceId: null, name: group.name, root: `${folder}/${MEMORY_DIR_NAME}`, readOnly: false };
}

/** The viewer's newest DM layer key, for a hit in their shared Memory folder; null without a DM. */
export async function newestDmKey(projectId: string, userId: string): Promise<string | null> {
  const dms = await dmAgentsOf(projectId, userId);
  return dms.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]?.spaceId ?? null;
}

/** 409 for a read-only layer or workspace memory before its import, 403 without write access. */
export function assertWrites(layer: Layer): void {
  if (layer.notImported) {
    throw new MemoryError(409, 'project_folder_not_imported', 'Workspace memory opens for writing once the workspace’s files are imported to its project folder.');
  }
  if (layer.readOnly) throw new MemoryError(409, 'layer_read_only', 'This channel is archived. Its memory is read-only.');
  if (!layer.canWrite) throw new MemoryError(403, 'forbidden', 'You can only read this memory.');
}

/** A person as memory files name them: the profile display name, never an email; "A member" when there is none. */
export async function authorName(userId: string): Promise<string> {
  // The app's `participantLabel` rule: the display name, else the email's local part (never the whole email).
  const who = (await resolveUserIdentities([userId])).get(userId);
  const name = who?.displayName?.trim();
  return (name && !name.includes('@') ? name : who?.email?.split('@')[0]?.trim()) || 'A member';
}

const LABEL_CHARS = 80;

/**
 * A thread's label: its first prompt on one line, at most 80 characters; "a
 * thread" when it has none. The caller checked the viewer may open it. A
 * thread of a private channel noted into any other layer is "a private
 * thread": its words never leave the channel (`targetSpaceId`: the layer's space, null for Company).
 */
export async function threadLabelOf(projectId: string, sessionId: string, targetSpaceId: string | null): Promise<string> {
  const [row] = await db
    .select({
      firstPrompt: sql<string | null>`${projectSessions.metadata}->>'first_prompt'`,
      spaceId: projectSessions.spaceId,
      visibility: projectSpaces.visibility,
    })
    .from(projectSessions)
    .leftJoin(projectSpaces, eq(projectSpaces.spaceId, projectSessions.spaceId))
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  if (row?.visibility === 'private' && row.spaceId !== targetSpaceId) return 'a private thread';
  const text = row?.firstPrompt?.replace(/\s+/g, ' ').trim() ?? '';
  if (!text) return 'a thread';
  return text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1).trimEnd()}…` : text;
}
