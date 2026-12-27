// /v1/drives: a project's Files. One drive per project; every route below the
// list resolves the drive and the caller's access at the path it touches.
// A folder the caller may not see answers 404, so a path is never an oracle
// for someone's private folder.

import { failureText } from '../shared/error-cause';
import { SESSION_GROUPS_DIR } from '@kortix/shared';
import { logger } from '../lib/logger';
import { requestMemo } from '../lib/request-context';
import { createRoute, z } from '@hono/zod-openapi';
import { ConfigChangeHeldResultSchema } from '@kortix/api-contract';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { combinedAuth } from '../middleware/auth';
import { callerKortixSessionId } from '../middleware/caller-session';
import { configBoundaryHold, gateConfigTreeWrite } from '../middleware/agent-operation-gate';
import { getAgentGrant, isProjectSessionPrincipal } from '../middleware/agent-scope';
import { claimRequestAnswer, requestDeadlineSignal } from '../middleware/request-deadline';
import { isHumanCaller } from '../connectors/share';
import { actorFor } from '../middleware/actor';
import { usableDriveAgents, writableDriveAgents } from './agent-drives';
import { adminRuleReaches, agentGrantWithoutSession } from './caller-grants';
import { agentOwnFolder } from './agent-folder';
import { featureDisabledBody } from '../feature-flags/gate';
import { pathAccessSwitch } from '../feature-flags/registry';
import { rejectSandboxTokens } from '../middleware/reject-sandbox-tokens';
import { impersonationDeniedError } from '../middleware/impersonation';
import { getImpersonationContext } from '../shared/impersonation';
import { auth, defaultHook, errors, json, makeOpenApiApp } from '../openapi';
import { actorOf } from '../iam/actor';
import { PROJECT_ACTIONS } from '../iam/actions';
import { listAccessible } from '../iam/authorize';
import { visibleDirectory } from '../iam/directory-visibility';
import {
  agentSessionWorkspaceAllowsRepository,
  assertAgentSessionWorkspaceAllowsRepository,
  assertProjectCapability,
  CONFIG_VOLUME_ROUTE,
  configGeneralRowById,
  configGrantById,
  configGranteeInWorkspace,
  configShareView,
  configTreeListedFile,
  configTreeShown,
  GENERAL_WORKSPACE_LABEL,
  configTreeTopEntries,
  configTreeCallerOf,
  configTreeWriter,
  isVolumeVersion,
  listConfigTreeFolder,
  loadConfigTree,
  loadProjectForUser,
  moveConfigTreePath,
  projectCapabilityAllowed,
  readConfigTreeFile,
  removeConfigTreePath,
  resolveUserIdentities,
  generalRoleIdOf,
  generalRowLabels,
  hiddenResourcesForRequest,
  setGeneralAccess,
  shareConfigPath,
  unshareConfigGrant,
  writeConfigTreeFile,
  type ConfigTree,
  type ConfigTreeRequest,
  type ConfigTreeWrite,
  type ConfigTreeWriter,
  whileIndexPending,
} from '../projects/surface';
import { CONFIG_TREE, CONFIG_TREE_FOLDERS, CONFIG_TREE_TOP_FOLDERS, configTreeFolderOf, configTreeSource, isConfigTreePath, isGeneralRoleTree, levelTreeOf, mayWriteConfigPath, pathLevel } from '../iam/path-access';
import {
  FILES_RESERVED_NAME_CODE,
  reservedDriveName,
  reservedMemoryName,
  reservedMemoryNameMessage,
  reservedNameMessage,
  reservedNamesIn,
} from './reserved-names';
import { PROJECT_FOLDER_DIR, type ProjectFolderRight, driveStateOf, projectDriveState, projectFolderOwnsPath, workspaceFolderOf } from './project-folder';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { isUuid } from '../shared/validate';
import type { AppEnv } from '../types';
import {
  dismissConflict,
  driveConflict,
  peopleReachingWorkspace,
  principalNames,
  projectAgentServiceAccount,
  projectNames,
  shareablePrincipals,
} from './queries';
import { normalizeDrivePath } from './access';
import { requestAccessFields } from '../iam/request-access';
import { listAdminFolderReads, noteAdminFolderAccess } from './admin-access';
import { noteDriveWrite } from './conflicts';
import { DrivePathBusyError, withDrivePathLease, writeOutsideDrivePathLeases } from './path-leases';
import {
  type FolderAccess,
  type FolderGrant,
  type FolderLevel,
  type FolderSubject,
  AGENT_MOUNT_PATH,
  AGENTS_DIR,
  FOLDER_MARKER,
  USERS_DIR,
  adminOnlyPersonalFolder,
  folderAccess,
  folderAccessAtLeast,
  folderListed,
  folderVisible,
  generalListFolder,
  grantableFolder,
  type ListedAccess,
  listedAccess,
  grantCounts,
  projectFolderGone,
  grantReaches,
  grantsCovering,
  pathWithinFolder,
  folderKnownToTree,
  planFolderMounts,
  sessionMountCandidates,
  personalFolderOf,
  NO_PRIVATE_CHANNEL_FOLDERS,
  PRIVATE_CHANNELS_DIR,
  type PrivateChannelFolders,
  privateChannelFolderOf,
  reservedRootInUse,
} from './folders';
import {
  type DriveRow,
  driveStats,
  driveSubjectFor,
  driveVolume,
  privateChannelRows,
  sessionGroupFolderNames,
  enforceProjectMounts,
  ensureProjectDrive,
  getDrive,
  type FolderListRow,
  listFolderGrants,
  listFolderListRows,
  moveFolderAndSharing,
  openConflictRows,
  readDriveVolume,
  removeFolderGrant,
  removeFolderListRowsUnder,
  type SessionFacts,
  planSessionDrivesWithGrants,
  sessionFilesScopeFor,
  setFolderGrant,
  setFolderListRow,
  shareFolderWithPeople,
  toDriveJson,
  userEmails,
  sharedDrivesOn,
  writeDriveVolume,
} from './service';
import { type DriveUpload, openDriveUpload, sealDriveUpload } from './upload-token';
import {
  assertDriveWriteFits,
  driveFolderSizes,
  driveLimitsFor,
  driveVolumeUsage,
  accountDriveUsage,
  FOLDER_MOUNT_WARN_RATIO,
  forgetDriveUsage,
  MAX_DRIVE_REQUEST_BYTES,
} from './limits';
import {
  type DriveLimitDetail,
  DriveStorageError,
  type DriveStorageStatus,
  commitVolumeUpload,
  driveStorageAvailable,
  planVolumeUpload,
  putVolumeUploadBlock,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  removeVolumeFile,
  restoreVolume,
  sandboxMountLimit,
  statVolumeFile,
  writeVolumeFile,
  FILE_CHANGED_MESSAGE,
} from './volumes';
import { FILE_POINT, volumeFileHistory } from './file-history';
import { bareVersion, baseOnLive, volumeSameBytesStore, writeOnBase } from './same-bytes-write';
import { versionAuthor, versionKind } from './version-labels';
import { assertUploadName, assertUploadType, checkUploadType, readUploadHead, UPLOAD_SNIFF_BYTES, uploadTypeError } from '../shared/upload-type-policy';

export const MAX_DRIVE_UPLOAD_BYTES = MAX_DRIVE_REQUEST_BYTES;
/** A block of the block upload, as storage takes it. */
const UPLOAD_BLOCK_BYTES = 1024 * 1024;
type DriveContext = Context<AppEnv>;

/** What the caller may do (decision AD82): `list` shows the name only, with `path_access` on; flag off it never shows. */
const AccessSchema = z.enum(['none', 'list', 'read', 'write', 'manage']);
const LevelSchema = z.enum(['read', 'write', 'manage']);
/** A general access row's level: `list` ("Can list", AD82) or a content level. */
const GeneralLevelSchema = z.enum(['list', 'read', 'write', 'manage']);

const DriveSchema = z
  .object({
    driveId: z.string(),
    accountId: z.string(),
    projectId: z.string(),
    kind: z.literal('project'),
    name: z.string(),
    sizeBytes: z.number().nullable(),
    sizeLimitBytes: z.number().nullable(),
    fileCount: z.number().nullable(),
    lastChangeAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    access: AccessSchema,
    personalFolder: z.string().nullable(),
    openConflicts: z.number(),
    /** The shared Drives the caller reaches through an agent they may use (`shared_drives` on); empty while it is off. */
    sharedWithMe: z.array(z.object({ path: z.string(), access: AccessSchema })).optional(),
    /** The project's `shared_drives` flag: off, Drive is My files only. */
    sharedDrives: z.boolean().optional(),
  })
  .openapi('Drive');

const FolderGrantSchema = z
  .object({
    /**
     * The stored grant, for `DELETE …/access/{grantId}`. `null`: Kortix derives
     * the grant on each request and stores no row, so it cannot be unshared:
     * the caller's level on `/Project` (it follows repository access), on a
     * Space's folder, a Bot's folder or an agent's own folder.
     */
    grantId: z.string().nullable(),
    path: z.string(),
    /** Granted on a folder above this one. */
    inherited: z.boolean(),
    /** Made by Kortix: a person's own folder, a private channel's members. */
    system: z.boolean(),
    principalType: z.enum(['user', 'group', 'agent']),
    principalId: z.string(),
    label: z.string(),
    level: LevelSchema,
  })
  .openapi('FolderGrant');

/**
 * One stored general access row of a config path (Drive-style Access Plan
 * A2.12): the level of everyone in the workspace (`workspace`) or of whoever
 * holds a role (`role`), on the path or a folder above it.
 */
const FolderGeneralAccessRowSchema = z
  .object({
    /** The stored row, for `DELETE …/access/{grantId}`. */
    grantId: z.string(),
    path: z.string(),
    /** Set on a folder above this one. */
    inherited: z.boolean(),
    /** `workspace`: everyone in the workspace; `role`: whoever holds the role `principalId`. */
    principalType: z.enum(['workspace', 'role']),
    /** The role's id; null for the workspace. */
    principalId: z.string().nullable(),
    /** "Everyone in the workspace", or the role's name. */
    label: z.string(),
    /** `list` ("Can list", AD82): the names only. A Files folder holds only the workspace's row at `list`. */
    level: GeneralLevelSchema,
    /** Written by Kortix (the switch, a new folder, the one-time step: `seed`), or set by a person (`manual`). */
    source: z.enum(['seed', 'manual']),
  })
  .openapi('FolderGeneralAccessRow');

const DriveConflictSchema = z
  .object({
    conflictId: z.string(),
    path: z.string(),
    originalPath: z.string(),
    detectedAt: z.string(),
  })
  .openapi('DriveConflict');

const DriveEntrySchema = z
  .object({
    path: z.string(),
    name: z.string(),
    type: z.enum(['file', 'dir', 'symlink']),
    size: z.number(),
    mtime: z.number(),
    /** What the caller may do with this entry. */
    access: AccessSchema,
    /** The folder has sharing of its own (grants made on it). */
    shared: z.boolean().optional(),
  })
  .openapi('DriveEntry');

const DriveVersionSchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    kind: z.enum(['created', 'edit', 'sync', 'restore']),
    author: z.enum(['drive', 'session', 'system']),
    changes: z.object({ changed: z.number(), deleted: z.number() }),
  })
  .openapi('DriveVersion');

const DriveFileVersionSchema = z
  .object({
    id: z.string(),
    deleted: z.boolean(),
    size: z.number(),
    mtime: z.number(),
  })
  .openapi('DriveFileVersion');

const DriveParams = z.object({ driveId: z.string() });
/** Sessions whose mounts a sharing change has not reached yet (see enforceProjectMounts). */
const PendingSchema = z.object({ pendingSessions: z.number() });
/**
 * What every route says of the config tree. The text is shared, so the
 * routes' docs stay in step with projects/config-tree.ts.
 */
const CONFIG_TREE_DOC =
  ' With `path_access` on (and the config volume serving the workspace), `/Config` shows the config volume\'s head path for path (`/Config/kortix.yaml`, `/Config/agents/<name>.yaml`, `/Config/skills/<slug>/SKILL.md`) at the caller\'s level: ' +
  'a path at level none is absent and answers 404. A write there goes through the config write path as the caller: it saves a new config version, holds an agent session\'s change for a person (202, the write path\'s body: `status: "held"`, `change_request`), or answers the write path\'s refusal unchanged. ' +
  'Nothing moves between `/Config` and the rest of Files (409 `files_move_crosses_config`), and a Drive path never takes its name at its top level, in any case (409 `files_reserved_name_taken`, `folders`). `/Agents` is a Drive folder: each agent\'s own folder is `/Agents/<agent>`.';
const PathQuery = z.object({ path: z.string().optional() });

function fail(
  status: DriveStorageStatus,
  message: string,
  code?: string,
  detail?: DriveLimitDetail | { folders: string[] } | ReturnType<typeof requestAccessFields>,
  retryAfterSeconds?: number,
): never {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  throw new HTTPException(status, {
    message,
    // The log line of a refusal names its code (http-errors.ts).
    ...(code ? { cause: { code } } : {}),
    // A limit refusal names its limit and numbers beside `code` (drives/limits.ts).
    res: new Response(JSON.stringify({ error: true, message, status, ...(code ? { code } : {}), ...(detail ?? {}) }), {
      status,
      headers,
    }),
  });
}

function callerId(c: DriveContext): string {
  const userId = c.get('userId');
  if (!userId) fail(403, 'Files require a signed-in user');
  return userId;
}

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The project as the caller may use it, or null: the loader answers a refusal with its own 403. */
async function projectFor(c: DriveContext, projectId: string, action: 'read' | 'session' | 'write'): Promise<LoadedProject | null> {
  try {
    return await loadProjectForUser(c, projectId, action);
  } catch (err) {
    if (err instanceof HTTPException && (err.status === 403 || err.status === 404)) return null;
    throw err;
  }
}

/** Project access as a yes or no. */
async function mayUseProject(c: DriveContext, projectId: string, action: 'read' | 'session' | 'write') {
  return !!(await projectFor(c, projectId, action));
}

interface Caller {
  drive: DriveRow;
  /** The project row and the request's actor, as the read gate loaded them. */
  project: LoadedProject;
  userId: string;
  subject: FolderSubject;
  grants: FolderGrant[];
  /** The caller's own folder; null for a session that reaches only its own folders. */
  personalFolder: string | null;
  /** Set for a session token outside its person's own private session (`sessionCallerOn`). */
  session?: { principalId: string; agentName: string };
  /**
   * The general access rows at "Can list" (decision AD82), read with
   * `path_access` on only: they reach everyone in the workspace, a session
   * too, and show names, never content ({@link listedAt}). Empty flag off.
   */
  listRows: FolderListRow[];
}

// replica-local: one entry per in-flight request, dropped with the request.
const sessionScopes = new WeakMap<Request, { scope: 'person' | 'session'; sessionId: string; session: SessionFacts }>();

/**
 * The name each person's own folder lists under: their display name, else
 * their email, else the folder's handle. Owners come from the folder's
 * system grant (the one Kortix made for its person).
 */
async function personalFolderNames(grants: readonly FolderGrant[], paths: readonly string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  for (const g of grants) {
    if (g.source === 'system' && g.principalType === 'user' && personalFolderOf(g.path) === g.path && paths.includes(g.path)) owners.set(g.path, g.principalId);
  }
  const people = await resolveUserIdentities([...owners.values()]);
  const names = new Map<string, string>();
  for (const [path, userId] of owners) {
    const who = people.get(userId);
    const name = who?.displayName?.trim() || who?.email || null;
    if (name) names.set(path, name);
  }
  return names;
}

/** The person behind the request on `drive` (`driveSubjectFor`), after the HTTP refusals. */
async function callerOn(c: DriveContext, drive: DriveRow): Promise<Caller> {
  const userId = callerId(c);
  const projectId = drive.projectId!;
  const project = await projectFor(c, projectId, 'read');
  if (!project) fail(404, 'Files not found');
  const scoped = sessionScopes.get(c.req.raw);
  if (scoped?.scope === 'session') return sessionCallerOn(drive, project, userId, scoped.sessionId, scoped.session);
  const bound = callerKortixSessionId(c);
  const actor = await actorFor(c, drive.accountId);
  if (await agentGrantWithoutSession(actor ?? null, bound)) fail(404, 'Files not found');
  const human = isHumanCaller({ credentialKind: actor?.credential.kind, boundSessionId: bound });
  // The project folder follows the rights the repository routes ask of this credential.
  const projectRights = (action: ProjectFolderRight) => projectCapabilityAllowed(c, userId, drive.accountId, projectId, action);
  // A session that acts as its agent has no admin reach while `path_access` is on (AD12).
  const pathAccess = resolveFeatureFlag(project.row.metadata, 'path_access');
  const adminRule = adminRuleReaches({ actor: actor ?? null, bound, pathAccess });
  const [listRows, subject] = await Promise.all([
    pathAccess ? listFolderListRows(drive) : [],
    driveSubjectFor(
      drive,
      userId,
      async (action) => (action === 'session' || adminRule) && mayUseProject(c, projectId, action),
      bound,
      human,
      (opts) => usableDriveAgents(actor ?? null, projectId, opts),
      projectRights,
      // With `kortix_v2_ux` on, writing agents is the key to write the own folder of each primary agent they may run.
      (agents) => writableDriveAgents(actor ?? null, projectId, agents, () => mayWriteConfigPath('agents', (action) => projectCapabilityAllowed(c, userId, drive.accountId, projectId, action))),
      { state: driveStateOf(project.row.metadata), ...(scoped && scoped.sessionId === bound ? { session: scoped.session } : {}) },
    ),
  ]);
  return { drive, project, listRows, ...subject };
}

/**
 * A session outside its person's own private session (shared, chat,
 * scheduled, triggered): exactly the folders it mounts, at the mount's level,
 * with no slot limit (as `kortix search` reads them). Its person's folders and
 * an admin's reach never count. Every stored grant stays in `grants`, reaching
 * nobody here, so a move or delete still sees a shared folder and asks for
 * `manage`, which a session never has.
 */
async function sessionCallerOn(drive: DriveRow, project: LoadedProject, userId: string, sessionId: string, session: SessionFacts): Promise<Caller> {
  const projectId = drive.projectId!;
  if (session.projectId !== projectId) fail(404, 'Files not found');
  const [{ plan, grants, privateChannelFolders }, listRows] = await Promise.all([
    planSessionDrivesWithGrants({
      accountId: drive.accountId,
      projectId,
      sessionId,
      bootingUserId: null,
      agentName: session.agentName,
      slots: Number.MAX_SAFE_INTEGER,
      known: { drive, session, metadata: project.row.metadata },
    }),
    // A session sees listed names too (AD82), so its agent can ask for one; it never mounts them.
    resolveFeatureFlag(project.row.metadata, 'path_access') ? listFolderListRows(drive) : Promise.resolve([]),
  ]);
  const principalId = `session:${sessionId}`;
  const reach: FolderGrant[] = plan.mounts.map((m) => ({
    path: m.path,
    level: m.readOnly ? 'read' : 'write',
    principalType: 'agent',
    principalId,
    source: 'system',
  }));
  return {
    drive,
    project,
    userId,
    grants: [...grants, ...reach],
    personalFolder: null,
    subject: { agentIds: new Set([principalId]), admin: false, privateChannelFolders, projectFolderMade: plan.projectFolderMade, pathAccess: plan.pathAccess, oneTree: plan.oneTree },
    session: { principalId, agentName: session.agentName },
    listRows,
  };
}

/** An admin opened `path` in another person's own folder: the owner sees it, and the audit log has it. */
function noteAdminOpen(caller: Caller, path: string, level: FolderAccess | FolderLevel): void {
  const folder = adminOnlyPersonalFolder(path, caller.grants, caller.subject);
  if (!folder) return;
  void noteAdminFolderAccess({
    driveId: caller.drive.driveId,
    accountId: caller.drive.accountId,
    projectId: caller.drive.projectId!,
    folder,
    path,
    adminUserId: caller.userId,
    level,
  });
}

async function loadDrive(c: DriveContext): Promise<Caller> {
  const driveId = c.req.param('driveId') ?? '';
  const drive = isUuid(driveId) ? await getDrive(driveId) : null;
  if (!drive || drive.kind !== 'project' || !drive.projectId) fail(404, 'Files not found');
  // A project-bound token (a session's) reaches only its own project's drive.
  const tokenProjectId = c.get('tokenProjectId');
  if (tokenProjectId && tokenProjectId !== drive.projectId) fail(404, 'Files not found');
  return callerOn(c, drive);
}

/**
 * {@link loadDrive} for a read that may run several times inside one request:
 * a list asks `GET /:driveId/access` in this process once per open folder
 * request (`folderGrantable`), each time as the same person on the same drive.
 * Shared only inside that request, and only between calls that carry the very
 * same credential; a call with none (an in-process caller) shares nothing.
 */
function loadDriveOnce(c: DriveContext): Promise<Caller> {
  const credential = ['authorization', 'cookie', 'x-api-key'].map((name) => c.req.header(name) ?? null);
  if (credential.every((value) => value === null)) return loadDrive(c);
  return requestMemo(`drive-caller:${JSON.stringify([c.req.param('driveId'), c.get('userId') ?? null, ...credential])}`, () => loadDrive(c));
}

/** The caller's access at `path`; 404 for a path they may not see, 403 when they see it but need more. */
function need(caller: Caller, path: string, level: FolderLevel): FolderAccess {
  const access = folderAccess(path, caller.grants, caller.subject);
  // AD82: an item at "Can list" is seen by name, so opening it answers 403 with the ask, never 404.
  if (access === 'none' && folderListed(path, caller.listRows, caller.subject)) listOnly(caller, path, level);
  if (caller.session) needInSession(caller.session.agentName, path, access, level, folderVisible(path, caller.grants, caller.subject));
  if (!folderVisible(path, caller.grants, caller.subject)) fail(404, 'File or folder not found');
  if (!folderAccessAtLeast(access, level)) {
    if (level === 'manage') fail(403, 'You cannot change who has access to this folder', SHARE_NEEDS_MANAGE);
    if (level === 'write') fail(403, 'You can only view this folder', LEVEL_INSUFFICIENT);
    fail(403, 'You cannot open this folder');
  }
  noteAdminOpen(caller, path, level);
  return access;
}

/**
 * The caller may see what a file held before. In `/Project` and `/Memory`,
 * which agents write together, who writes the file may. Elsewhere it takes
 * manage: an earlier version can be older than the caller's own access.
 */
function needHistory(caller: Caller, path: string): void {
  if (configFolderAt(caller, path)) fail(400, 'A config file has its own versions: read them with the config history.', 'config_tree_file_history');
  const workspace = pathWithinFolder(path, PROJECT_FOLDER_DIR) || pathWithinFolder(path, workspaceFolderOf(caller.subject).memory);
  if (workspace) need(caller, path, 'write');
  else if (need(caller, path, 'write') !== 'manage') fail(403, 'Only someone who manages this folder can open earlier versions of its files', 'file_history_needs_manage');
}

/** The code of a refusal at "Can list" (AD82): the caller sees the name and may ask for access. */
export const LIST_ONLY_CODE = 'list_only';

/**
 * The refusal at "Can list" (decision AD82): 403 with the access request to
 * send (`request_access`, `ask`): read on the item for a read, the level asked
 * for a write or a share. A session's agent sends the same request
 * (`kortix access ask`), and a person who manages the folder decides it.
 */
function listOnly(caller: Caller, path: string, level: FolderLevel): never {
  const ask = requestAccessFields('folder', `${caller.drive.driveId}:${path}`, level);
  fail(403, `You can see ${path} in the list but not open it. Ask for access: ${ask.ask}`, LIST_ONLY_CODE, ask);
}

/**
 * {@link listOnly} for a config tree path (AD82): the request names the path
 * whose access decides it (an agent's folder: its file,
 * `/Config/agents/<name>.yaml`), which a share takes. Read: a person
 * reads and proposes changes there (AD96).
 */
function configListOnly(caller: Caller, tree: ConfigTree, path: string, level: FolderLevel): never {
  return listOnly(caller, levelTreeOf(path, tree.access.root), level);
}

/** The level a listing shows at `path`: the caller's level, else `list` where a "Can list" row covers it (AD82). */
function listedAt(caller: Caller, path: string): ListedAccess {
  return listedAccess(path, caller.grants, caller.listRows, caller.subject);
}

/**
 * {@link need} for a session that reaches only its own folders. The message
 * names the fix (add the folder to the agent) and is the same for every path
 * the session does not reach, so it says nothing about what exists there.
 */
function needInSession(agentName: string, path: string, access: FolderAccess, level: FolderLevel, visible: boolean): void {
  if (level === 'manage' && access !== 'manage') {
    fail(403, 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.', 'session_cannot_share');
  }
  if (folderAccessAtLeast(access, level)) return;
  if (access === 'none' && !visible) {
    fail(
      404,
      `This session does not reach ${path}. A shared, chat or scheduled session reaches only the folders added to its agent "${agentName}" and its thread's folder. ` +
        `A project admin adds the folder in Drive (Share → agent "${agentName}") or runs \`kortix drive share <folder> --agent ${agentName} [--write]\` in their own session.`,
      'folder_not_granted_to_agent',
    );
  }
  if (level === 'write' && access === 'read') {
    fail(
      403,
      `This session can only read ${path}: agent "${agentName}" has read access. A project admin gives it write access in Drive or with \`kortix drive share <folder> --agent ${agentName} --write\`.`,
      'folder_read_only_for_agent',
    );
  }
}

/**
 * The folders shared with the caller, outside their own folder, top-most
 * only: each one granted to an agent they may use (a shared Drive) and, with
 * `path_access` on, each one shared with them or a team of theirs (a
 * `manual` grant `listFolderGrants` counts, Drive-style Access Plan A2.6).
 * Never a folder Kortix made for them (`system`: a private channel's, a
 * Space's, a Bot's), which has its own place in the tree. A session-bound
 * credential has no share with its person (`driveSubjectFor`, AD12).
 */
function sharedDrivesOf(caller: Caller): Array<{ path: string; access: FolderAccess }> {
  const paths = new Set<string>();
  const { userId, groupIds, agentIds } = caller.subject;
  for (const g of countingGrants(caller)) {
    const viaAgent = g.principalType === 'agent' && grantReaches(g, { agentIds });
    const viaShare = g.principalType !== 'agent' && g.source === 'manual' && grantReaches(g, { userId, groupIds });
    if (!viaAgent && !viaShare) continue;
    if (caller.personalFolder && pathWithinFolder(g.path, caller.personalFolder)) continue;
    paths.add(g.path);
  }
  return [...paths]
    .filter((p) => ![...paths].some((other) => other !== p && pathWithinFolder(p, other)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((path) => ({ path, access: levelAt(caller, path) }));
}

/**
 * What the caller may do at `path` in Files: the Files level of `pathLevel`
 * (iam/path-access.ts) over the caller's grants and subject. With
 * `path_access` on, a share with the person counts there (`driveSubjectFor`).
 */
function levelAt(caller: Pick<Caller, 'grants' | 'subject'>, path: string): FolderAccess {
  return pathLevel({ files: { grants: caller.grants, subject: caller.subject } }, 'files', path);
}

/** The project's private channel folders, as the caller's folder rules know them. */
function privateFolders(caller: Pick<Caller, 'subject'>): PrivateChannelFolders {
  return caller.subject.privateChannelFolders ?? NO_PRIVATE_CHANNEL_FOLDERS;
}

/**
 * The caller's grants that count (`grantCounts`): for a reader that walks the
 * grants itself instead of asking `folderAccess`. A move, a delete and an
 * unshare still read every stored grant in `caller.grants`.
 */
function countingGrants(caller: Pick<Caller, 'grants' | 'subject'>): FolderGrant[] {
  return caller.grants.filter((g) => grantCounts(g, caller.subject.projectFolderMade, caller.subject.pathAccess) && !projectFolderGone(g.path, caller.subject));
}

/** Folders that hold the tree together: never moved, deleted or renamed. */
function structural(path: string, caller: Caller): boolean {
  return (
    path === '/' ||
    path === USERS_DIR ||
    // `/Channels` and `/Spaces` hold the tree together only while they hold a reserved folder.
    reservedRootInUse(path, privateFolders(caller)) ||
    personalFolderOf(path) === path ||
    privateChannelFolderOf(path, privateFolders(caller)) === path ||
    path === caller.personalFolder ||
    // The project folder the import made, and its memory and apps folders; what is in them follows its access. With one tree, `/Memory`.
    ((!!caller.subject.projectFolderMade || !!caller.subject.oneTree) && workspaceFolderOf(caller.subject).structure.includes(path))
  );
}

/** The project folder holds no stored grant: who reaches it follows repository access (drives/project-folder.ts). */
const PROJECT_FOLDER_NOT_SHAREABLE = 'project_folder_not_shareable';

/**
 * 403: changing who reaches a path needs manage there. Sharing, stopping a
 * share, and moving or deleting a shared folder; a config path takes the
 * same code. The body is otherwise as before the code (`error`, `message`,
 * `status`).
 */
const SHARE_NEEDS_MANAGE = 'share_needs_manage';

/**
 * 403: a Files write where the caller only reads (the name `@kortix/sdk`
 * gives it, `DRIVE_ACCESS_REFUSAL_CODES`). The body is otherwise as before
 * the code (`error`, `message`, `status`).
 */
const LEVEL_INSUFFICIENT = 'level_insufficient';

function drivePath(raw: string | undefined, opts: { allowRoot: boolean }): string {
  const path = normalizeDrivePath(raw);
  if (!path || (!opts.allowRoot && path === '/')) fail(400, 'Invalid path');
  return path;
}

async function withStorage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DriveStorageError) fail(err.status, err.message, err.code, err.detail, err.retryAfterSeconds);
    throw err;
  }
}

const notFound = (): never => fail(404, 'File or folder not found');

/** One raw request body over 64 MiB: the SDK sends such a file in 1 MiB blocks instead. */
const bodyTooLarge = (requested: number): never =>
  fail(413, `One upload request carries at most ${MAX_DRIVE_UPLOAD_BYTES / 1024 / 1024} MB. Send a larger file with the block upload (POST …/files/upload).`, 'payload_too_large', {
    limit: 'request_bytes',
    max: MAX_DRIVE_UPLOAD_BYTES,
    requested,
  });

/**
 * The file a write replaces: its size (0 when there is none: an overwrite frees
 * what it replaces) and its permission bits, when storage reports them. Storage
 * gives a write without bits 0644, so a write passes these on: an upload or an
 * editor save keeps a script executable, as `cp` onto a file does.
 */
async function existingFile(drive: DriveRow, path: string): Promise<{ size: number; mode?: number }> {
  return readDriveVolume(
    drive,
    async (volume) => {
      try {
        const stat = await statVolumeFile(volume, path);
        return stat.type === 'file' ? { size: stat.size, ...(stat.mode !== undefined ? { mode: stat.mode } : {}) } : { size: 0 };
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return { size: 0 };
        throw err;
      }
    },
    () => ({ size: 0 }),
  );
}

/** {@link existingFile}, read once per request: the limits check and the write share one stat. */
function replacedFile(drive: DriveRow, path: string): () => Promise<{ size: number; mode?: number }> {
  let read: Promise<{ size: number; mode?: number }> | null = null;
  return () => (read ??= existingFile(drive, path));
}


/** The file's current version, as the download's ETag names it; null when there is no file. */
async function currentFileVersion(drive: DriveRow, path: string): Promise<string | null> {
  return readDriveVolume(
    drive,
    async (volume) => {
      try {
        const res = await readVolumeFile(volume, path);
        await res.body?.cancel().catch(() => undefined);
        return res.headers.get('etag');
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return null;
        throw err;
      }
    },
    () => null,
  );
}

/**
 * The version a save that names `ifMatch` writes on: `ifMatch` itself, or the
 * current version when a mounted session only re-committed the same bytes
 * (`drives/same-bytes-write.ts`). Null: the file changed since, or is gone.
 */
async function baseFor(drive: DriveRow, path: string, ifMatch: string): Promise<string | null> {
  return readDriveVolume(drive, (volume) => baseOnLive(() => currentFileVersion(drive, path), volumeSameBytesStore(volume), path, ifMatch), () => null);
}

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? '';
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

/** The agents a project declares. Best effort. */
async function projectAgentNames(projectId: string): Promise<string[]> {
  try {
    const { listProjectAgents } = await import('../channels/slack/selection');
    return (await listProjectAgents(projectId)).map((a) => a.name);
  } catch (err) {
    logger.warn('[drives] reading the project agents failed:', { error: failureText(err) });
    return [];
  }
}

/**
 * Whether the caller may name an agent in a share: with `path_access` on, an
 * agent hidden from them (`GET detail` leaves it out) answers as a missing one.
 */
async function agentSeenBy(caller: Pick<Caller, 'project' | 'subject'>): Promise<(name: string) => boolean> {
  if (!caller.subject.pathAccess) return () => true;
  const { actor, row } = caller.project;
  const hidden = await hiddenResourcesForRequest({ actor, projectId: row.projectId, row });
  return (name) => !hidden?.agent(name);
}

/** The service account of the agent a share names, or null: no such agent, or one the caller does not see ({@link agentSeenBy}). Its first share makes it. */
async function shareAgentIdentity(caller: Caller, name: string): Promise<string | null> {
  const projectId = caller.drive.projectId!;
  const [declared, existing, seen] = await Promise.all([projectAgentNames(projectId), projectAgentServiceAccount(projectId, name), agentSeenBy(caller)]);
  if (!seen(name) || (!declared.includes(name) && !existing)) return null;
  return existing ?? ensureAgentServiceAccount({ accountId: caller.drive.accountId, projectId, agentName: name });
}

// ─── The config in the Files tree (`path_access` on; projects/config-tree.ts) ───

/**
 * The config tree of the caller's workspace (`/Config/agents`, `/Config/skills`,
 * `/Config`), or null: `path_access` is off (read from the loaded row, no
 * query) or the config volume does not serve the workspace.
 */
async function configTreeOf(c: DriveContext, caller: Caller): Promise<ConfigTree | null> {
  const { row, actor } = caller.project;
  return loadConfigTree(row, configTreeCallerOf(c, row, actor, caller.userId));
}

/**
 * A read in a config tree folder by an agent session whose workspace has no
 * repository access: the raw config routes' 403
 * `session_repository_access_denied`, with their body. Nothing for any other
 * caller.
 */
async function configTreeReadGate(c: DriveContext, caller: Caller, tree: ConfigTree): Promise<void> {
  if (!tree.repository) await assertAgentSessionWorkspaceAllowsRepository(c, caller.project.row.accountId, caller.project.row.projectId, caller.project.row, CONFIG_VOLUME_ROUTE);
}

/** One entry of a Files listing (`DriveEntrySchema`). */
interface FilesEntry {
  path: string;
  name: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
  access: ListedAccess;
  shared?: boolean;
}

/**
 * The Files root with the config tree: the Drive's entries without the
 * config tree's top folder, then `/Config` where the caller sees it
 * (`configTreeTopEntries`, decision AD81).
 */
function rootWithConfigTree(tree: ConfigTree, listed: FilesEntry[]): FilesEntry[] {
  return [...listed.filter((e) => !CONFIG_TREE_TOP_FOLDERS.includes(e.path)), ...configTreeTopEntries(tree)];
}

/**
 * The writer of a config tree write, or the answer `POST /config/changes`
 * gives where it refuses one (projects/routes/config-versions.ts
 * `forWrite`), with its status and body: its read right
 * (`project.file.read`, with an agent session's repository gate: 403; or a
 * config grant at read or above on the config path of every tree path of
 * `paths`, S4 `ConfigRequestPaths`, as that route takes one), then a
 * person's direct save without `project.gitops.push` (403). Asked before
 * every check of the tree, as that route asks it before its own. Under an
 * act-as grant: 403 `impersonation_invalid` first, as that route answers.
 */
async function configTreeWriterFor(c: DriveContext, caller: Caller, tree: ConfigTree, paths: readonly string[]): Promise<ConfigTreeWriter | Response> {
  // Act-as never saves the config: the projects routes that write it are refused for a grant (shared/impersonation.ts),
  // and so is every Files write in the config tree, with the same 403 `impersonation_invalid`, before any check.
  if (getImpersonationContext()) throw impersonationDeniedError();
  const { row } = caller.project;
  // The config path each tree path stands on (a folder's: a grant on it covers every file below). One that names none
  // (`/Config` itself, a path no config path maps to) takes no grant: IAM's read right decides.
  const configPaths = paths.map((path) => configTreeSource(path, tree.access.root));
  const request = configPaths.every((path): path is string => !!path) ? { row, paths: configPaths } : undefined;
  // In view mode a session has no repository access and keeps the config at its level (M1), as on `/config/changes`.
  await assertProjectCapability(c, caller.userId, row.accountId, row.projectId, PROJECT_ACTIONS.PROJECT_FILE_READ, undefined, request, CONFIG_VOLUME_ROUTE);
  // An agent's rules on a config change (`config.changes.create`): the list, and whose config it may change (in view
  // mode, the agents its config paths configure).
  await gateConfigTreeWrite(c, request ? request.paths.map((path) => ({ path })) : null);
  const gate = await configTreeWriter(tree, configTreeRequest(c));
  return gate.ok ? gate.writer : configTreeAnswer(c, gate.refused, () => notFound());
}

/** {@link configTreeOf} when Files path `path` is in a config tree folder ({@link configFolderAt}); null for every other path, with no query. */
async function configTreeAt(c: DriveContext, caller: Caller, path: string): Promise<ConfigTree | null> {
  return configFolderAt(caller, path) ? configTreeOf(c, caller) : null;
}

/** The config tree folder that holds Files path `path` (exact case), or null: the path is the Drive's. `/Agents` is the Drive's alone (AD81). */
function configFolderAt(_caller: Caller, path: string): string | null {
  return configTreeFolderOf(path);
}

/** A path the share routes send to the config grants: `path_access` on and a config tree path ({@link configFolderAt}). */
function configSharePath(caller: Caller, path: string): boolean {
  return caller.subject.pathAccess === true && isConfigTreePath(path);
}

/** What the write path reads of this request beyond the actor, as `POST /config/changes` reads it. */
function configTreeRequest(c: DriveContext): ConfigTreeRequest {
  return {
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
    sessionId: callerKortixSessionId(c),
    onBehalfOfUserId: c.get('onBehalfOfUserId') as string | null | undefined,
    claimAnswer: () => claimRequestAnswer(c),
    ...(configBoundaryHold(c) ? { needsPerson: configBoundaryHold(c) } : {}),
  };
}

/**
 * The answer of a config tree write: the tree's refusal as Files answers
 * its own; else the write path's answer unchanged (a refusal with its body,
 * a change held for a person: 202 with its body); a save answers `saved`
 * of the new version's id.
 */
function configTreeAnswer(c: DriveContext, result: ConfigTreeWrite, saved: (version: string) => Response): Response {
  if (!result.ok) fail(result.refusal.status, result.refusal.message, result.refusal.code);
  const { answer } = result;
  if (!answer.ok) return c.json(answer.body, answer.status);
  if (answer.status === 202) return c.json(answer.body, 202);
  return saved((answer.body as { version: { id: string } }).version.id);
}

/**
 * `PUT …/files/content` in the config tree: the body (UTF-8 text) saved
 * whole through the write path, on the version `If-Match` names (the ETag
 * of the download: a path changed since then answers the write path's 409
 * `config_conflict`), else on the head this request read.
 */
async function saveConfigTreeFile(c: DriveContext, caller: Caller, tree: ConfigTree, path: string): Promise<Response> {
  // AD82, AD96: a save asks for read, "Can view and propose changes": at read the save becomes a suggestion (AD2).
  if (await configTreeListedFile(tree, path)) configListOnly(caller, tree, path, 'read');
  const writer = await configTreeWriterFor(c, caller, tree, [path]);
  if (writer instanceof Response) return writer;
  const declared = Number(c.req.header('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(declared);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (body.byteLength > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(body.byteLength);
  assertUploadType({ surface: 'drive_file', filename: path, mime: c.req.header('content-type'), head: body.subarray(0, UPLOAD_SNIFF_BYTES) });
  const ifMatch = c.req.header('if-match');
  const base = ifMatch ? bareVersion(ifMatch) : undefined;
  if (base !== undefined && !isVolumeVersion(base)) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
  const saved = await writeConfigTreeFile(tree, path, body, { writer, ...(base ? { base } : {}), deadline: requestDeadlineSignal(c) });
  return configTreeAnswer(c, saved, (version) => {
    c.header('etag', `"${version}"`);
    return c.json({ path, size: body.byteLength, version: `"${version}"` });
  });
}

/**
 * 409 `files_reserved_name_taken` (decision AD30, drives/reserved-names.ts):
 * while the config tree shows, a Drive route does not create, rename, move
 * or share into a top-level name it takes (`Config`, in any case). Reads
 * nothing for any other path.
 */
async function refuseReservedName(caller: Caller, path: string): Promise<void> {
  // With one tree, a name that looks like workspace memory's `/Memory` is taken too.
  const memoryName = caller.subject.oneTree ? reservedMemoryName(path) : null;
  if (memoryName) fail(409, reservedMemoryNameMessage([memoryName]), FILES_RESERVED_NAME_CODE, { folders: [memoryName] });
  const name = reservedDriveName(path);
  if (!name || !(await configTreeShown(caller.project.row))) return;
  fail(409, reservedNameMessage([name]), FILES_RESERVED_NAME_CODE, { folders: [name] });
}

/** 409 `files_move_crosses_config`: a move between the config tree and the Drive, while the config tree shows. */
async function refuseMoveAcrossConfig(caller: Caller, from: string, to: string): Promise<void> {
  if (!configFolderAt(caller, from) === !configFolderAt(caller, to) || !(await configTreeShown(caller.project.row))) return;
  fail(
    409,
    `${CONFIG_TREE_TOP_FOLDERS.join(', ')} holds the workspace config, which keeps its own versions: nothing moves between it and the rest of Files. Copy the file instead.`,
    'files_move_crosses_config',
  );
}

export const drivesApp = makeOpenApiApp<AppEnv>();

drivesApp.use('*', combinedAuth);
// A sandbox token names no person, so it has no folder access to act with.
drivesApp.use('*', rejectSandboxTokens);
// A session token acts as the person who started the session in their own
// private session; in any other session it reaches only the folders the
// session mounts (`sessionFilesScope`, `sessionCallerOn`).
drivesApp.use('*', async (c, next) => {
  const sessionId = c.get('sessionId');
  if (c.get('authType') === 'pat' && sessionId) {
    const found = await sessionFilesScopeFor(sessionId, c.get('userId') ?? null);
    if (!found) fail(403, 'Only a session a person started can use Files');
    sessionScopes.set(c.req.raw, { ...found, sessionId });
  }
  await next();
});

// GET /v1/drives?projectId=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/',
    operationId: 'drives.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The project’s Files',
    description: 'Creates the project’s drive and the caller’s own folder (`/Users/<name>`) on first use.',
    ...auth,
    request: { query: z.object({ projectId: z.string() }) },
    responses: { 200: json(z.object({ drives: z.array(DriveSchema) }), 'Files'), ...errors(401, 403, 404) },
  }),
  async (c) => {
    const projectId = c.req.query('projectId');
    if (!projectId || !isUuid(projectId)) fail(400, 'projectId is required');
    const tokenProjectId = c.get('tokenProjectId');
    if (tokenProjectId && tokenProjectId !== projectId) fail(404, 'Project not found');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) fail(404, 'Project not found');
    const drive = await ensureProjectDrive(loaded.row.accountId, projectId);
    const caller = await callerOn(c, drive);
    const [stats, conflicts, limits] = await Promise.all([
      driveStats(drive),
      openConflictRows(drive.driveId),
      driveLimitsFor(drive.accountId).catch(() => null),
    ]);
    const visible = conflicts.filter((r) => levelAt(caller, r.path) !== 'none');
    return c.json({
      drives: [
        {
          ...toDriveJson(drive, {
            access: levelAt(caller, '/'),
            personalFolder: caller.personalFolder,
            openConflicts: visible.length,
            stats,
            limitBytes: limits?.projectBytes ?? null,
          }),
          sharedWithMe: sharedDrivesOf(caller),
          sharedDrives: await sharedDrivesOn(drive.projectId!),
        },
      ],
    });
  },
);

// ─── Usage and limits ─────────────────────────────────────────────────────

const DriveLimitsSchema = z
  .object({
    /** What this project's Files may hold; null = no Kortix limit (Platinum's still applies). */
    projectBytes: z.number().nullable(),
    /** What all the account's projects' Files may hold together; null = no limit. */
    accountBytes: z.number().nullable(),
    /** The largest one file. */
    fileBytes: z.number(),
    /** One raw upload request (`PUT …/files/content`); the block upload takes larger files. */
    requestBytes: z.number(),
    /** The largest folder a session mounts. */
    folderMountBytes: z.number(),
    /** Folders one session mounts at most. */
    mountsPerSession: z.number(),
  })
  .openapi('DriveLimits');

const DriveFolderUsageSchema = z
  .object({
    path: z.string(),
    bytes: z.number(),
    /** False when storage stopped before the end of the folder: `bytes` is then a floor. */
    complete: z.boolean(),
    /** `near_limit` from 80 % of `folderMountBytes`; `over_limit` past it: sessions cannot mount the folder. */
    state: z.enum(['ok', 'near_limit', 'over_limit']),
  })
  .openapi('DriveFolderUsage');

const DriveUsageSchema = z
  .object({
    driveId: z.string(),
    projectId: z.string(),
    /** What the project's Files hold now; null when storage could not say. */
    usedBytes: z.number().nullable(),
    fileCount: z.number().nullable(),
    limits: DriveLimitsSchema,
    /** The account's Files across its projects, when the account has a limit. */
    account: z.object({ usedBytes: z.number(), limitBytes: z.number(), complete: z.boolean() }).nullable(),
    /** The folders the caller can see that sessions mount, each against the folder-mount cap. */
    folders: z.array(DriveFolderUsageSchema),
  })
  .openapi('DriveUsage');

const LimitsShape = (l: Awaited<ReturnType<typeof driveLimitsFor>>) => ({
  projectBytes: l.projectBytes,
  accountBytes: l.accountBytes,
  fileBytes: l.fileBytes,
  requestBytes: l.requestBytes,
  folderMountBytes: l.folderMountBytes,
  mountsPerSession: l.mountsPerSession,
});

// GET /v1/drives/usage?account_id=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/usage',
    operationId: 'drives.usage.list',
    'x-kortix-action': 'billing.read',
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Files storage of an account, per project',
    description:
      'The account’s total Files storage against the plan’s limits, and what each project the caller may read holds. Needs `billing.read` on the account (`account_id`, else the caller’s own); a project the caller cannot read is counted in the total but not listed.',
    ...auth,
    request: { query: z.object({ account_id: z.string().optional() }) },
    responses: {
      200: json(
        z.object({
          accountId: z.string(),
          usedBytes: z.number(),
          /** False when storage could not say what some project holds. */
          complete: z.boolean(),
          limits: DriveLimitsSchema,
          projects: z.array(
            z.object({ projectId: z.string(), name: z.string(), driveId: z.string(), usedBytes: z.number().nullable(), fileCount: z.number().nullable() }),
          ),
        }),
        'Files storage',
      ),
      ...errors(401, 403),
    },
  }),
  async (c) => {
    const { resolveBillingReadAccountId } = await import('../billing/http-require-billing-write');
    const accountId = await resolveBillingReadAccountId(c);
    // billing.read shows the account's total, not every project's name: the
    // rows are the projects the caller may read (owners and admins: all), as
    // the account cost rollup does (router/routes/usage.ts).
    const [limits, usage, accessible] = await Promise.all([
      driveLimitsFor(accountId),
      accountDriveUsage(accountId),
      actorOf(c, accountId).then((actor) => listAccessible(actor, PROJECT_ACTIONS.PROJECT_READ, 'project')),
    ]);
    const visible = usage.projects.filter((p) =>
      accessible.mode === 'all' ? true : accessible.mode === 'allow_only' ? accessible.allowed.has(p.projectId) : false,
    );
    const names = await projectNames(visible.map((p) => p.projectId));
    return c.json({
      accountId,
      usedBytes: usage.usedBytes,
      complete: usage.complete,
      limits: LimitsShape(limits),
      projects: visible
        .map((p) => ({ ...p, name: names.get(p.projectId) ?? '' }))
        .sort((a, b) => (b.usedBytes ?? 0) - (a.usedBytes ?? 0)),
    });
  },
);

// GET /v1/drives/:driveId/usage
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/usage',
    operationId: 'drives.usage.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'What the project’s Files hold, and their limits',
    description:
      'The project’s Files against its plan’s limits (one file, one folder a session mounts, the project, the account), and each folder the caller can see that sessions mount, so a folder near the folder-mount cap shows before a session fails to mount it.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(DriveUsageSchema, 'Usage'), ...errors(401, 403, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const drive = caller.drive;
    const limits = await driveLimitsFor(drive.accountId);
    const candidates = [...new Set([caller.personalFolder, ...countingGrants(caller).map((g) => g.path)])].filter(
      (p): p is string => !!p && p !== '/' && p !== USERS_DIR && levelAt(caller, p) !== 'none',
    );
    const [usage, account, sizes] = await Promise.all([
      driveVolumeUsage(drive),
      limits.accountBytes === null ? Promise.resolve(null) : accountDriveUsage(drive.accountId),
      driveFolderSizes(drive, candidates),
    ]);
    const folders = [...sizes.values()]
      .map((f) => ({
        ...f,
        state:
          f.bytes > limits.folderMountBytes
            ? ('over_limit' as const)
            : f.bytes >= limits.folderMountBytes * FOLDER_MOUNT_WARN_RATIO
              ? ('near_limit' as const)
              : ('ok' as const),
      }))
      .sort((a, b) => b.bytes - a.bytes);
    return c.json({
      driveId: drive.driveId,
      projectId: drive.projectId ?? '',
      usedBytes: usage?.usedBytes ?? null,
      fileCount: usage?.fileCount ?? null,
      limits: LimitsShape(limits),
      account:
        account && limits.accountBytes !== null
          ? { usedBytes: account.usedBytes, limitBytes: limits.accountBytes, complete: account.complete }
          : null,
      folders,
    });
  },
);

// GET /v1/drives/:driveId/files
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/files',
    operationId: 'drives.files.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List a folder',
    description:
      'Only what the caller may see. Folders shared with the caller appear even before anything was written to them. ' +
      'With `path_access` on, an item that only a general access row at "Can list" reaches is listed by name with `access: \'list\'` (decision AD82): ' +
      'a listing of a folder at `list` names its entries at `list`, and reading or downloading a file there answers 403 `list_only` with `request_access` and `ask`, the request to send for read.' +
      CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: PathQuery },
    responses: { 200: json(z.object({ entries: z.array(DriveEntrySchema), access: AccessSchema }), 'Folder entries'), ...errors(400, 401, 404, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const { drive, grants, subject } = caller;
    // A folder that exists only as a grant, and the shared badge, follow the grants that count.
    const counting = countingGrants(caller);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    // With `path_access` on, the config tree folders list the config volume's head at the caller's level.
    const tree = path === '/' ? await configTreeOf(c, caller) : await configTreeAt(c, caller, path);
    if (tree && path !== '/') {
      await configTreeReadGate(c, caller, tree);
      const listed = await withStorage(() => listConfigTreeFolder(tree, path));
      return listed ? c.json(listed) : notFound();
    }
    // A folder on the way to one the caller may read opens for traversal even
    // without access of its own (`/Users` for someone with a share in another
    // person's folder). The visibility filter below lists only the entries on
    // that way, never the folder's other contents.
    // AD82: a folder at "Can list" lists its entries by name, each at `list` (or the caller's own level).
    if (path !== '/' && !folderVisible(path, grants, subject) && !folderListed(path, caller.listRows, subject)) notFound();
    noteAdminOpen(caller, path, 'read');
    const raw = await withStorage(() =>
      readDriveVolume(
        drive,
        (volume) =>
          listVolumeFiles(volume, path, false).catch((err) => {
            // A person's own folder, or a shared one, before its first write.
            if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found' && (folderKnownToTree(path, counting) || folderListed(path, caller.listRows, subject))) {
              return [];
            }
            throw err;
          }),
        () => [],
      ),
    );
    const entries = raw
      .filter((e) => !(e.type === 'file' && baseName(e.path) === FOLDER_MARKER && Number(e.size) === 0))
      .filter((e) => !(e.type === 'dir' && e.path === '/lost+found'))
      // Kortix's own bookkeeping (the fold job's markers) is not a folder of anyone's.
      .filter((e) => !e.path.startsWith('/.kortix'))
      .map((e) => ({ path: e.path, name: baseName(e.path), type: e.type, size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0) }));
    // Folders that exist only as grants so far (a new person's folder, an
    // Agent Drive before its first write): shown, so the tree can be walked to them.
    const seen = new Set(entries.map((e) => e.path));
    const virtual = new Set<string>();
    // AD82: a folder at "Can list" shows like a shared one, before its first write too.
    const listedRoots = subject.pathAccess ? caller.listRows.filter((r) => generalListFolder(r.path)).map((r) => ({ path: r.path })) : [];
    for (const g of [...counting, ...listedRoots]) {
      if (!pathWithinFolder(g.path, path) || g.path === path) continue;
      const child = `${path === '/' ? '' : path}/${g.path.slice(path === '/' ? 1 : path.length + 1).split('/')[0]}`;
      if (!seen.has(child)) virtual.add(child);
    }
    if (path === '/' && !seen.has(USERS_DIR)) virtual.add(USERS_DIR);
    for (const v of virtual) entries.push({ path: v, name: baseName(v), type: 'dir', size: 0, mtime: 0 });
    const sharedPaths = new Set(counting.filter((g) => g.source !== 'system').map((g) => g.path));
    // A person's own folder is named by their handle (`/Users/ana.lima`); it lists under their name.
    const personNames = path === USERS_DIR ? await personalFolderNames(grants, entries.map((e) => e.path)) : null;
    // A private channel's folder is named by its id (`/Channels/<space_id>`); it lists under `#<slug>`.
    const channelNames = entries.some((e) => privateChannelFolderOf(e.path, privateFolders(caller)) === e.path)
      ? new Map((await privateChannelRows(drive.projectId!)).flatMap((r) => (r.folder && r.slug ? [[r.folder, `#${r.slug}`] as const] : [])))
      : null;
    // A space's folder is named by its id (`/Spaces/<group_id>`); it lists under the space's name.
    const spaceNames = path === SESSION_GROUPS_DIR ? await sessionGroupFolderNames(drive.projectId!) : null;
    const listed = entries
      .filter((e) => folderVisible(e.path, grants, subject) || folderListed(e.path, caller.listRows, subject))
      .map((e) => {
        const access = listedAt(caller, e.path);
        return {
          ...e,
          // AD82: an entry at "Can list" shows its name only, as the config tree lists one: no size, no time, no `shared`.
          ...(access === 'list' ? { size: 0, mtime: 0 } : {}),
          ...(channelNames?.has(e.path) ? { name: channelNames.get(e.path)! } : {}),
          ...(spaceNames?.has(e.path) ? { name: spaceNames.get(e.path)! } : {}),
          ...(personNames?.has(e.path) ? { name: personNames.get(e.path)! } : {}),
          access,
          ...(e.type === 'dir' && access !== 'list' && sharedPaths.has(e.path) ? { shared: true } : {}),
        };
      });
    return c.json({
      access: listedAt(caller, path),
      // `/Config` takes its name in the root: every route sends it to the config.
      entries: tree ? rootWithConfigTree(tree, listed) : listed,
    });
  },
);

// GET /v1/drives/:driveId/files/content
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/files/content',
    operationId: 'drives.files.content.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Download a file',
    description:
      'Raw bytes. `download=1` adds `Content-Disposition: attachment`. Honors `Range`. `at` (an id of `GET …/files/history`) answers the file as it was then, to who may read that history. A config file answers whole, with the config version it was read at as its ETag (the `If-Match` of a save).' +
      CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string(), download: z.string().optional(), at: z.string().optional() }) },
    responses: {
      200: { description: 'File bytes', content: { 'application/octet-stream': { schema: z.any() } } },
      206: { description: 'Partial file bytes', content: { 'application/octet-stream': { schema: z.any() } } },
      416: { description: 'Requested range is not satisfiable; Content-Range names the file size' },
      ...errors(400, 401, 404, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    const download = c.req.query('download');
    const at = historyPoint(c.req.query('at'));
    if (at) needHistory(caller, path);
    const tree = await configTreeAt(c, caller, path);
    if (tree) {
      await configTreeReadGate(c, caller, tree);
      const bytes = await withStorage(() => readConfigTreeFile(tree, path));
      if (!bytes && (await configTreeListedFile(tree, path))) configListOnly(caller, tree, path, 'read');
      if (!bytes) return notFound();
      // The whole file at the head this request read; the ETag names that version, a save's `If-Match`.
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-length': String(bytes.byteLength),
        etag: `"${tree.head}"`,
      });
      if (download === '1' || download === 'true') headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(baseName(path))}`);
      return new Response(new Uint8Array(bytes), { status: 200, headers });
    }
    need(caller, path, 'read');
    const upstream = await withStorage(() =>
      readDriveVolume(caller.drive, (volume) => readVolumeFile(volume, path, c.req.header('range') ?? undefined, at), notFound),
    );
    const headers = new Headers({
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    for (const h of ['content-length', 'content-range', 'etag', 'accept-ranges']) {
      const value = upstream.headers.get(h);
      if (value) headers.set(h, value);
    }
    if (download === '1' || download === 'true') {
      headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(baseName(path))}`);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
);

/** An `at` or `before` of a request: an id of a file's history, or undefined. */
function historyPoint(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!FILE_POINT.test(raw)) fail(400, 'Invalid version');
  return raw;
}

const FILE_HISTORY_MAX = 25;

// GET /v1/drives/:driveId/files/history
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/files/history',
    operationId: 'drives.files.history.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List the versions of a file, newest first',
    description:
      'Every version storage still holds (about 7 days), the current one first, whoever wrote it: a save in Files, an agent, or a shell command in a session. ' +
      'Read one with `GET …/files/content?at=<id>`; write it back to restore it. `deleted` is a moment without the file. ' +
      '`complete: false`: there are older ones, go on with `before=<the last id>`, whose version is answered again first. ' +
      'In `/Project` and workspace memory it takes write on the file; elsewhere manage (403 `file_history_needs_manage`). A config file answers 400 `config_tree_file_history`: the config has its own versions. ' +
      'A Drive that is not live answers 409 `file_history_not_kept`: it keeps both copies when two sessions change one file.',
    ...auth,
    request: {
      params: DriveParams,
      query: z.object({ path: z.string(), before: z.string().optional(), limit: z.coerce.number().int().min(1).max(FILE_HISTORY_MAX).optional() }),
    },
    responses: {
      200: json(z.object({ versions: z.array(DriveFileVersionSchema), complete: z.boolean() }), 'Versions'),
      ...errors(400, 401, 403, 404, 409, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    const before = historyPoint(c.req.query('before'));
    needHistory(caller, path);
    const { limit } = c.req.valid('query') as { limit?: number };
    const found = await withStorage(() =>
      readDriveVolume(caller.drive, (volume) => volumeFileHistory(volume, path, { limit: limit ?? 10, ...(before ? { before } : {}) }), () => ({ versions: [], complete: true })),
    );
    if (!found) return fail(409, 'These files keep no history per file: when two sessions change one, both copies stay.', 'file_history_not_kept');
    if (!found.versions.length) return notFound();
    return c.json({
      versions: found.versions.map((v) => ({ id: v.id, deleted: v.version === null, size: v.size, mtime: v.mtime })),
      complete: found.complete,
    });
  },
);

// PUT /v1/drives/:driveId/files/content
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/files/content',
    operationId: 'drives.files.content.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Upload a file',
    description: `Raw request body, at most ${MAX_DRIVE_UPLOAD_BYTES} bytes (413 \`payload_too_large\`). Replaces an existing file at the path. With \`If-Match\` (the ETag the file was downloaded with), a file changed since then is refused with 409 \`file_changed\`. A file that does not fit the Files limits (\`GET …/usage\`) is refused before its bytes are read: 403 \`storage_limit_exceeded\` (\`limit\`: \`project_bytes\` or \`account_bytes\`, with \`max\`, \`used\`, \`requested\`), 413 \`file_too_large\` (\`limit: file_bytes\`); a write into a folder sessions mount that would take it past the folder-mount cap answers 422 \`sub_path_too_large\`; busy storage answers 429 with \`Retry-After\`. A config file is UTF-8 text (422 \`config_file_not_text\`), saved on the version \`If-Match\` names (a path changed since: 409 \`config_conflict\`); its answer names the new version.` + CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(z.object({ path: z.string(), size: z.number(), version: z.string().optional() }), 'Uploaded'),
      202: json(ConfigChangeHeldResultSchema, 'A config file an agent session saved, held for a person: nothing saved'),
      ...errors(400, 401, 403, 404, 409, 413, 415, 422, 429, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    if (parentOf(path) === '/' || parentOf(path) === USERS_DIR) fail(400, 'Put files in a folder');
    const tree = await configTreeAt(c, caller, path);
    // The write path's answers (a 202 held change, its refusals) are not this route's typed bodies.
    if (tree) return (await saveConfigTreeFile(c, caller, tree, path)) as never;
    await refuseReservedName(caller, path);
    need(caller, path, 'write');
    // The upload type policy: a program's name or type is refused before its bytes are read.
    assertUploadName({ surface: 'drive_file', filename: path, mime: c.req.header('content-type') });
    const declared = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(declared);
    const replaced = replacedFile(caller.drive, path);
    // The limits are checked on the declared size before the body is read, so
    // an upload that cannot fit is refused before its bytes travel.
    if (Number.isFinite(declared)) await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: declared, replaces: async () => (await replaced()).size }));
    const body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(body.byteLength);
    assertUploadType({ surface: 'drive_file', filename: path, mime: c.req.header('content-type'), head: body.subarray(0, UPLOAD_SNIFF_BYTES) });
    if (!Number.isFinite(declared)) await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: body.byteLength, replaces: async () => (await replaced()).size }));
    // A save from an editor names the version it was opened at (the download's
    // ETag). Someone else's write since then refuses the save instead of
    // silently replacing their change. Storage enforces it atomically with the
    // write (If-Match on the volume write); the read here only refuses a save
    // that is already stale before its bytes are sent.
    const ifMatch = c.req.header('if-match');
    const base = ifMatch ? await withStorage(() => baseFor(caller.drive, path, ifMatch)) : null;
    if (ifMatch && !base) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    const { mode } = await withStorage(replaced);
    const written = await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) =>
        base
          ? writeOnBase(volumeSameBytesStore(volume, { mode }), path, body, base)
          : writeVolumeFile(volume, path, body, { overwrite: true, ...(mode !== undefined ? { mode } : {}) }),
      ),
    );
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    // The version this write made, as storage answered it: a read afterwards
    // could name a later save's version and let the next save clobber it.
    const version = ifMatch && written.version ? `"${bareVersion(written.version)}"` : null;
    if (version) c.header('etag', version);
    return c.json({ path: written.path ?? path, size: written.size ?? body.byteLength, ...(version ? { version } : {}) }, 200);
  },
);

// The block upload, for files of any size (the PUT above takes at most 64
// MiB): plan names the file and the sha256 of each 1 MiB block, storage
// answers which blocks it lacks, only those are sent, and the commit lands
// the whole file at once. The upload id is sealed to the caller, the drive
// and the path (drives/upload-token.ts); write access at the path is checked
// again at every block and at the commit.

const UploadParams = z.object({ driveId: z.string(), uploadId: z.string() });

/** Storage forgot the upload: it lapsed (16 min without a block), was committed, or was cancelled. */
async function withUploadStorage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await withStorage(fn);
  } catch (err) {
    if (err instanceof HTTPException && err.status === 404) fail(404, 'The upload expired. Start it again.', 'upload_not_found');
    throw err;
  }
}

/** The upload the caller planned on this drive, with write access at its path checked now. */
async function callerUpload(c: DriveContext): Promise<{ caller: Caller; upload: DriveUpload }> {
  const caller = await loadDrive(c);
  const upload = openDriveUpload(c.req.param('uploadId') ?? '', { driveId: caller.drive.driveId, userId: caller.userId });
  if (!upload) fail(404, 'Upload not found', 'upload_not_found');
  await refuseBlockUploadIntoConfig(caller, upload.path);
  need(caller, upload.path, 'write');
  return { caller, upload };
}

/**
 * While the config tree shows: a block upload into it answers 400 (a config
 * file is saved whole, with `PUT …/files/content`), one into a reserved
 * top-level name of the Drive 409 `files_reserved_name_taken`.
 */
async function refuseBlockUploadIntoConfig(caller: Caller, path: string): Promise<void> {
  if (configFolderAt(caller, path) && (await configTreeShown(caller.project.row))) {
    fail(400, 'A config file is saved whole: send it with PUT …/files/content.', 'config_tree_block_upload');
  }
  await refuseReservedName(caller, path);
}

// POST /v1/drives/:driveId/files/upload
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/upload',
    operationId: 'drives.files.uploads.create',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Start a block upload',
    description:
      '`blocks` is the lowercase sha256 of each 1 MiB block of the file, in order (the last may be short). Answers the upload id and the blocks storage lacks: send each with `PUT …/files/upload/{uploadId}/blocks/{sha}`, then commit. Replaces an existing file at the path. With `If-Match`, a file changed since is refused with 409 `file_changed`, here and at the commit. An upload without a block for 16 minutes expires. ' +
      'The upload type policy applies (415 `upload_type_blocked`, `upload_content_mismatch`, `upload_type_not_allowed`): the name here, the first block\u2019s bytes when it arrives. The first block is always listed in `missing`. ' +
      'With `path_access` on, a config file is saved whole with `PUT …/files/content` (400 `config_tree_block_upload`), and a Drive path never takes the name `Agents`, `Skills` or `Config` at its top level, in any case (409 `files_reserved_name_taken`).',
    ...auth,
    request: {
      params: DriveParams,
      body: {
        required: true,
        content: {
          'application/json': {
            schema: z.object({
              path: z.string(),
              size: z.number().int().positive(),
              blocks: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
            }),
          },
        },
      },
    },
    responses: {
      200: json(z.object({ uploadId: z.string(), missing: z.array(z.string()), expiresAt: z.string().nullable() }), 'Planned'),
      ...errors(400, 401, 403, 404, 409, 413, 415, 422, 429, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const { path: rawPath, size, blocks } = c.req.valid('json') as { path: string; size: number; blocks: string[] };
    const path = drivePath(rawPath, { allowRoot: false });
    if (parentOf(path) === '/' || parentOf(path) === USERS_DIR) fail(400, 'Put files in a folder');
    await refuseBlockUploadIntoConfig(caller, path);
    need(caller, path, 'write');
    assertUploadName({ surface: 'drive_file', filename: path });
    if (blocks.length !== Math.ceil(size / UPLOAD_BLOCK_BYTES)) fail(400, `A file of ${size} bytes has ${Math.ceil(size / UPLOAD_BLOCK_BYTES)} blocks`);
    // Before any block is sent: a file that does not fit is refused here.
    const replaced = replacedFile(caller.drive, path);
    await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: size, replaces: async () => (await replaced()).size }));
    const ifMatch = c.req.header('if-match');
    if (ifMatch && !(await withStorage(() => baseFor(caller.drive, path, ifMatch)))) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    const { mode } = await withStorage(replaced);
    const plan = (await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) =>
        planVolumeUpload(volume, { files: [{ path, size, blocks, ...(mode !== undefined ? { mode } : {}) }], overwrite: true }),
      ),
    )) as { upload_id?: unknown; missing?: unknown; expires_at?: unknown };
    if (typeof plan.upload_id !== 'string' || !plan.upload_id) fail(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    const missing = Array.isArray(plan.missing) ? plan.missing.filter((m): m is string => typeof m === 'string') : [];
    // The upload type check reads the file's first block as it arrives
    // (PUT …/blocks/{sha}). It is always asked for, even when storage holds it,
    // so a refused file never replaces the one at the path.
    const head = blocks[0]!;
    const uploadId = sealDriveUpload({
      uploadId: plan.upload_id,
      driveId: caller.drive.driveId,
      userId: caller.userId,
      path,
      size,
      ...(ifMatch ? { ifMatch } : {}),
      head,
    });
    return c.json({
      uploadId,
      missing: missing.includes(head) ? missing : [head, ...missing],
      expiresAt: typeof plan.expires_at === 'string' ? plan.expires_at : null,
    });
  },
);

// PUT /v1/drives/:driveId/files/upload/:uploadId/blocks/:sha
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/files/upload/{uploadId}/blocks/{sha}',
    operationId: 'drives.files.uploads.blocks.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Send one block of a block upload',
    description: 'Raw request body, at most 1 MiB; its sha256 must equal `sha`. Safe to send again.',
    ...auth,
    request: { params: UploadParams.extend({ sha: z.string() }) },
    responses: { 204: { description: 'Stored' }, ...errors(400, 401, 403, 404, 413, 415, 429, 503) },
  }),
  async (c) => {
    const { caller, upload } = await callerUpload(c);
    const sha = c.req.param('sha') ?? '';
    if (!/^[0-9a-f]{64}$/.test(sha)) fail(400, 'A block is named by its lowercase sha256');
    const declared = Number(c.req.header('content-length') ?? NaN);
    const blockTooLarge = (requested: number): never =>
      fail(413, 'A block is at most 1 MiB', 'payload_too_large', { limit: 'block_bytes', max: UPLOAD_BLOCK_BYTES, requested });
    if (Number.isFinite(declared) && declared > UPLOAD_BLOCK_BYTES) blockTooLarge(declared);
    const body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength > UPLOAD_BLOCK_BYTES) blockTooLarge(body.byteLength);
    // The first block is the file's start: the upload type check reads it here.
    if (upload.head === sha) assertUploadType({ surface: 'drive_file', filename: upload.path, head: body.subarray(0, UPLOAD_SNIFF_BYTES) });
    await withUploadStorage(() => putVolumeUploadBlock(driveVolume(caller.drive), upload.uploadId, sha, body));
    return c.body(null, 204);
  },
);

// POST /v1/drives/:driveId/files/upload/:uploadId/commit
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/upload/{uploadId}/commit',
    operationId: 'drives.files.uploads.commit',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Commit a block upload',
    description: 'Lands the whole file at once, once every block storage lacked was sent. Safe to send again: a commit that landed answers the same.',
    ...auth,
    request: { params: UploadParams },
    responses: {
      200: json(z.object({ path: z.string(), size: z.number() }), 'Uploaded'),
      ...errors(400, 401, 403, 404, 409, 415, 503),
    },
  }),
  async (c) => {
    const { caller, upload } = await callerUpload(c);
    // ponytail: storage's commit takes no If-Match, so the check and the commit
    // are two steps; a save landing between them is overwritten. Add it when storage does.
    if (upload.ifMatch && !(await withStorage(() => baseFor(caller.drive, upload.path, upload.ifMatch!)))) {
      fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    }
    await withUploadStorage(() =>
      writeDriveVolume(caller.drive, (volume) => commitVolumeUpload(volume, upload.uploadId)),
    );
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    // Blocks are shared by their sha256, so a client can skip the first block,
    // or send it as a later block of another upload, and it was never checked.
    // The landed file is: its first bytes decide, and a refused file goes.
    const head = await withStorage(() =>
      readDriveVolume(caller.drive, (volume) => whileIndexPending(async () => {
        const response = await readVolumeFile(volume, upload.path, `bytes=0-${UPLOAD_SNIFF_BYTES - 1}`);
        return response.body ? readUploadHead(response.body) : new Uint8Array(0);
      }), notFound),
    );
    const typed = checkUploadType({ surface: 'drive_file', filename: upload.path, head });
    if (!typed.ok) {
      await withStorage(() => writeDriveVolume(caller.drive, (volume) => removeVolumeFile(volume, upload.path, false)));
      throw uploadTypeError(typed);
    }
    return c.json({ path: upload.path, size: upload.size });
  },
);

// POST /v1/drives/:driveId/files/mkdir
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/mkdir',
    operationId: 'drives.files.mkdir',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Create a folder',
    description:
      'A new top-level folder needs a project admin; inside a folder, write access to it. A config folder holds files: save one in it instead (400 `config_tree_folder_needs_file`). ' +
      'With `path_access` on, a new top-level folder made by a person who may manage it starts with general access "Can list" for everyone in the workspace (`general` of `GET access`): they see its names and open nothing until someone shares it. A folder made again by a person who may only write it, or by a session, keeps the general access it has. Under an act-as grant such a folder is refused (403 `impersonation_invalid`), as a share is: its "Can list" row would outlive the grant.' +
      CONFIG_TREE_DOC,
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ path: z.string() }) } } },
    },
    responses: { 200: json(z.object({ path: z.string() }), 'Folder'), ...errors(400, 401, 403, 404, 409, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath((c.req.valid('json') as { path: string }).path, { allowRoot: false });
    if (parentOf(path) === USERS_DIR) fail(400, 'People’s folders are made by Kortix');
    // Inside a config tree folder: no empty folder. The top folder's own name, in any case: the reserved name (409).
    if (configFolderAt(caller, path) && !CONFIG_TREE_TOP_FOLDERS.includes(path) && (await configTreeShown(caller.project.row))) {
      fail(400, 'A config folder holds config files: save a file in it (PUT …/files/content) and the folder is there.', 'config_tree_folder_needs_file');
    }
    await refuseReservedName(caller, path);
    need(caller, path, 'write');
    // AD82: a new top-level folder starts at "Can list" for everyone in the workspace; its manager may set "No access".
    // Only a caller who may set its general access writes that row (manage, never a session), so a writer who makes a
    // folder again (its marker gone) does not undo a manager's "No access". Decided before the write.
    const lists =
      caller.subject.pathAccess && parentOf(path) === '/' && generalListFolder(path) && !caller.session && !callerKortixSessionId(c) && levelAt(caller, path) === 'manage';
    // That row outlives an act-as grant, as a share does (the access routes are refused, shared/impersonation.ts):
    // under act-as no such folder is made, before the write, so no folder lands without the access it starts with.
    if (lists && getImpersonationContext()) throw impersonationDeniedError();
    await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) =>
        writeVolumeFile(volume, `${path}/${FOLDER_MARKER}`, new Uint8Array(), { overwrite: false }),
      ),
    );
    if (lists) await setFolderListRow(caller.drive, path, { grantedBy: caller.userId, source: 'seed' });
    return c.json({ path });
  },
);

/**
 * The stored grants at `path` and below, for a move or a delete, which takes
 * them along. With `path_access` on they are read here, the shares with
 * people included, for every caller: a session's caller or a session-bound
 * key holds only the grants that reach it (AD12). Read under the move's or
 * the delete's path lease (`withDrivePathLease`), so no share comes between
 * this read and the rows the move takes along. A caller that may only write a
 * folder does not move or delete one a person shared with another.
 */
async function grantsUnder(caller: Caller, path: string): Promise<FolderGrant[]> {
  const stored = caller.subject.pathAccess ? await listFolderGrants(caller.drive, { people: true }) : caller.grants;
  return stored.filter((g) => g.grantId && pathWithinFolder(g.path, path));
}

/**
 * {@link grantsUnder} for a caller who may change that sharing: moving or
 * deleting a shared folder changes who reaches it. So it asks what the access
 * routes ask: manage, and with `path_access` on a person (AD57), as a session
 * holds `manage` on its person's own folder. A "Can list" row on the folder or
 * below it (AD82, `listed`) is sharing too: its access route asks manage.
 */
async function sharingTakenAlong(c: DriveContext, caller: Caller, path: string): Promise<{ shared: FolderGrant[]; listed: boolean }> {
  const shared = await grantsUnder(caller, path);
  const listRows = caller.subject.pathAccess ? await listFolderListRows(caller.drive) : caller.listRows;
  const listed = listRows.some((r) => pathWithinFolder(r.path, path));
  if (listed || shared.some((g) => g.source !== 'system')) {
    need(caller, path, 'manage');
    await refuseSessionFileShare(c, caller);
  }
  return { shared, listed };
}

// POST /v1/drives/:driveId/files/move
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/move',
    operationId: 'drives.files.move',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Move or rename a file or folder',
    description:
      'Refuses to overwrite: an existing destination answers 409. A folder’s sharing moves with it, a "Can list" row included: a shared folder needs manage (403 otherwise) and never moves into the project folder (`/Project`) while `path_access` is off: 409 `project_folder_not_shareable`. With `path_access` on, it moves there only for a caller who manages the destination, as a share there asks (403 `share_needs_manage`), and never under an act-as grant (403 `impersonation_invalid`). With `path_access` on, a move holds its two paths while storage works: a share on them, or a move or a delete that overlaps them, answers 409 `folder_busy` (decision AD98). ' +
      '`/Project`, `/Project/Memory` and `/Project/Apps` are never moved or renamed once the project folder import made them (400).' +
      CONFIG_TREE_DOC,
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ from: z.string(), to: z.string() }) } } },
    },
    responses: {
      200: json(z.object({ from: z.string(), to: z.string(), pendingSessions: z.number().optional() }), 'Moved'),
      202: json(ConfigChangeHeldResultSchema, 'A config move an agent session made, held for a person: nothing moved'),
      ...errors(400, 401, 403, 404, 409, 422, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const body = c.req.valid('json') as { from: string; to: string };
    const from = drivePath(body.from, { allowRoot: false });
    const to = drivePath(body.to, { allowRoot: false });
    if (to === from || to.startsWith(`${from}/`)) fail(400, 'A folder cannot be moved into itself');
    // A destination that takes a top folder's name (any case), or a reserved name outside the config tree: 409.
    if (!configFolderAt(caller, to) || CONFIG_TREE_TOP_FOLDERS.includes(to)) await refuseReservedName(caller, to);
    await refuseMoveAcrossConfig(caller, from, to);
    const tree = await configTreeAt(c, caller, from);
    if (tree) {
      const writer = await configTreeWriterFor(c, caller, tree, [from, to]);
      if (writer instanceof Response) return writer as never;
      const moved = await moveConfigTreePath(tree, from, to, { writer, deadline: requestDeadlineSignal(c) });
      // The write path's answers (a 202 held change, its refusals) are not this route's typed bodies.
      return configTreeAnswer(c, moved, () => c.json({ from, to })) as never;
    }
    if (structural(from, caller)) fail(400, 'This folder cannot be moved or renamed');
    if (parentOf(to) === USERS_DIR) fail(400, 'Put files in a folder');
    need(caller, from, 'write');
    need(caller, to, 'write');
    // The top level holds only folders: renaming a team folder is fine, a file is not.
    if (parentOf(to) === '/') {
      const stat = await withStorage(() => readDriveVolume(caller.drive, (volume) => statVolumeFile(volume, from), notFound));
      if (stat.type !== 'dir') fail(400, 'Put files in a folder');
    }
    const intoProject = caller.subject.oneTree ? pathWithinFolder(to, workspaceFolderOf(caller.subject).dir) : await projectFolderOwnsPath(caller.drive.projectId!, to);
    // AD98: no share comes between the sharing read below and the rows the move takes along.
    const moved = await withStorage(() =>
      underPathLease(caller, [from, to], async () => {
        const { shared, listed } = await sharingTakenAlong(c, caller, from);
        // Its sharing moves with it. Into the project folder, it takes the authority the share routes ask there:
        // a 409 while `path_access` is off (no stored grant lands there), manage with it on (AD98), never only write.
        if ((shared.length > 0 || listed) && intoProject) {
          if (!caller.subject.pathAccess) {
            fail(
              409,
              `${from} is shared, and nothing in ${PROJECT_FOLDER_DIR} is shared: who reaches it follows repository access. Stop sharing ${from} first, or move it elsewhere.`,
              PROJECT_FOLDER_NOT_SHAREABLE,
            );
          }
          // Act-as writes no lasting sharing (the access routes are refused, shared/impersonation.ts): it carries none into /Project either.
          if (getImpersonationContext()) throw impersonationDeniedError();
          need(caller, to, 'manage');
        }
        return moveFolderAndSharing(caller.drive, from, to, notFound);
      }),
    );
    const pendingSessions = moved ? await enforceProjectMounts(caller.drive) : 0;
    noteDriveWrite(caller.drive.driveId);
    return c.json({ from, to, ...(pendingSessions ? { pendingSessions } : {}) }, 200);
  },
);

// DELETE /v1/drives/:driveId/files
drivesApp.openapi(
  createRoute({
    method: 'delete',
    path: '/{driveId}/files',
    operationId: 'drives.files.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Delete a file or folder',
    description:
      'A folder with contents needs `recursive=true`. Its sharing goes with it, a "Can list" row included, so a shared folder needs manage (403 otherwise). ' +
      'With `path_access` on, a delete holds its path while storage works: a share there, or a move or a delete that overlaps it, answers 409 `folder_busy` (decision AD98). ' +
      '`/Project`, `/Project/Memory` and `/Project/Apps` are never deleted once the project folder import made them (400); what is in them is.' +
      CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string(), recursive: z.string().optional() }) },
    responses: {
      204: { description: 'Deleted' },
      202: json(PendingSchema.or(ConfigChangeHeldResultSchema), 'Deleted; running sessions not yet in line with its sharing. In the config tree: an agent session\'s delete, held for a person'),
      ...errors(400, 401, 403, 404, 409, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    const recursive = c.req.query('recursive') === 'true' || c.req.query('recursive') === '1';
    const tree = await configTreeAt(c, caller, path);
    if (tree) {
      const writer = await configTreeWriterFor(c, caller, tree, [path]);
      if (writer instanceof Response) return writer as never;
      const removed = await removeConfigTreePath(tree, path, recursive, { writer, deadline: requestDeadlineSignal(c) });
      return configTreeAnswer(c, removed, () => c.body(null, 204));
    }
    if (structural(path, caller)) fail(400, 'This folder cannot be deleted');
    need(caller, path, 'write');
    // AD98: no share comes between the sharing read below and the rows the delete removes.
    const removed = await underPathLease(caller, [path], async () => {
      const { shared, listed } = await sharingTakenAlong(c, caller, path);
      await withStorage(() =>
        readDriveVolume(
          caller.drive,
          (volume) =>
            removeVolumeFile(volume, path, recursive).catch((err) => {
              if (!recursive && err instanceof DriveStorageError && err.status === 409 && err.code !== 'volume_busy') {
                fail(409, 'This folder is not empty: delete it with everything in it');
              }
              throw err;
            }),
          notFound,
        ),
      );
      for (const g of shared) await removeFolderGrant(caller.drive, g.grantId!);
      // AD82: the folder's "Can list" rows go with it, so a folder made again later starts as a new one.
      if (listed) await removeFolderListRowsUnder(caller.drive, path);
      return shared.length;
    });
    const pendingSessions = removed ? await enforceProjectMounts(caller.drive) : 0;
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    if (pendingSessions) return c.json({ pendingSessions }, 202);
    return c.body(null, 204);
  },
);

// ─── Sharing ──────────────────────────────────────────────────────────────

async function grantLabels(drive: DriveRow, grants: FolderGrant[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const users = grants.filter((g) => g.principalType === 'user').map((g) => g.principalId);
  const groups = grants.filter((g) => g.principalType === 'group').map((g) => g.principalId);
  const agents = grants.filter((g) => g.principalType === 'agent').map((g) => g.principalId);
  const [emails, { groups: groupRows, agents: agentRows }] = await Promise.all([userEmails(users), principalNames(groups, agents)]);
  for (const [id, email] of emails) out.set(`user:${id}`, email);
  for (const g of groupRows) out.set(`group:${g.id}`, g.name);
  for (const a of agentRows) out.set(`agent:${a.id}`, a.name ?? 'agent');
  return out;
}

/** A session (its own token or a token bound to one) never changes who reaches a config path. */
async function refuseSessionShare(c: DriveContext, caller: Caller): Promise<NonNullable<Awaited<ReturnType<typeof actorFor>>>> {
  const actor = await actorFor(c, caller.drive.accountId);
  if (caller.session || callerKortixSessionId(c) || !actor || actor.credential.kind === 'agent_session') {
    fail(403, 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.', 'session_cannot_share');
  }
  return actor;
}

/**
 * {@link refuseSessionShare} for a Files folder and its agents, with
 * `path_access` on (AD57: sharing is a person's). A session holds `manage` on
 * its person's own folder, so without this an agent could give another agent
 * that folder. Flag off: a person's own session shares, as before.
 */
async function refuseSessionFileShare(c: DriveContext, caller: Caller): Promise<void> {
  if (caller.subject.pathAccess) await refuseSessionShare(c, caller);
}

/**
 * GET access for a config tree path (`path_access` on, A2.5): its config grants and the role rule as general access.
 * With stored general access (A2.12): also its general access rows (`general`), and `generalAccess` computed from them.
 */
async function configAccessOf(c: DriveContext, caller: Caller, path: string) {
  const actor = await actorFor(c, caller.drive.accountId);
  if (!actor) fail(404, 'File or folder not found');
  const view = await configShareView(actor, caller.drive.projectId!, path);
  if (!view.exists || (view.level === 'none' && !view.ownerOrAdmin)) fail(404, 'File or folder not found');
  const [labels, generalLabels] = await Promise.all([grantLabels(caller.drive, view.grants), view.generalOn ? generalRowLabels(caller.drive.accountId, view.generalRows) : null]);
  return {
    path,
    access: view.level,
    grantable: true,
    grants: view.grants.map((g) => ({
      grantId: g.grantId,
      path: g.path,
      inherited: g.path !== path,
      system: g.source === 'system',
      principalType: g.principalType,
      principalId: g.principalId,
      label: labels.get(`${g.principalType}:${g.principalId}`) ?? g.principalId,
      level: g.level,
    })),
    generalAccess: { action: view.general.action, level: view.general.level, others: view.general.others },
    ...(generalLabels
      ? {
          general: view.generalRows.map((r) => ({
            grantId: r.grantId,
            path: r.path,
            inherited: r.path !== path,
            principalType: r.audience,
            principalId: r.roleId,
            label: generalLabels.get(r.grantId) ?? r.grantId,
            level: r.level,
            source: r.source === 'seed' ? ('seed' as const) : ('manual' as const),
          })),
        }
      : {}),
  };
}

/**
 * The caller may change who reaches config tree path `path`: manage there, or a workspace owner or admin (AD18),
 * inside the scope of the workspace key it acts with. A path at none for it (the read scope hides it) answers 404.
 */
async function mayShareConfig(c: DriveContext, caller: Caller, path: string) {
  const actor = await refuseSessionShare(c, caller);
  const view = await configShareView(actor, caller.drive.projectId!, path);
  if (!view.exists || (view.level === 'none' && !view.ownerOrAdmin)) fail(404, 'File or folder not found');
  if (view.outOfKeyScope) fail(403, `This key's scope does not hold ${view.general.action}, so it cannot change who has access to this path`, 'key_scope_insufficient');
  if (!view.mayShare) fail(403, 'You cannot change who has access to this path', SHARE_NEEDS_MANAGE);
  return view;
}

/** PUT access for a config tree path: a config grant to a person, a team or an agent; or its general access (A2.12). */
async function shareConfig(c: DriveContext, caller: Caller, path: string, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  const view = await mayShareConfig(c, caller, path);
  // A path whose level its agent's file decides (`/Config/agents/<n>.md`): a grant on it would open nothing.
  if (view.decidedAt !== path) fail(400, `Access to ${path} follows ${view.decidedAt}: share that instead.`, 'config_path_follows_agent');
  const { drive } = caller;
  const projectId = drive.projectId!;
  if (body.principalType === 'workspace' || body.principalType === 'role') return setConfigGeneral(caller, path, view.generalOn, body);
  const id = (body.principalId ?? '').trim();
  let principal: { type: 'user' | 'group' | 'agent'; id: string };
  if (body.principalType === 'agent') {
    const serviceAccountId = (await shareAgentIdentity(caller, id)) ?? fail(404, 'No agent by that name in this project');
    await refuseShareAgentCannotRead(projectId, path, id, serviceAccountId);
    principal = { type: 'agent', id: serviceAccountId };
  } else {
    principal = await granteeInWorkspace(drive, { type: body.principalType, id });
  }
  const grantId = await shareConfigPath({ accountId: drive.accountId, projectId, path, principal, level: contentLevel(body.level), grantedBy: caller.userId });
  return { grantId };
}

/** The code of a config share outside `/Config/agents` with an agent whose own rules leave `project.file.read` out (decision AD77). */
export const AGENT_CANNOT_READ_FILES = 'agent_cannot_read_files';

/**
 * Decision AD77: an agent whose own rules leave `project.file.read` out reads
 * no config path outside `/Config/agents`, whatever is shared with it
 * (iam/path-access.ts `grantWithinAgentRules`). A share there would save and
 * give it nothing, so it is refused, with what to do instead.
 */
async function refuseShareAgentCannotRead(projectId: string, path: string, agent: string, serviceAccountId: string): Promise<void> {
  if (pathWithinFolder(path, CONFIG_TREE.agents)) return;
  const { agentMayReadFiles } = await import('../config-releases/view');
  if (await agentMayReadFiles(projectId, agent, serviceAccountId)) return;
  fail(
    422,
    `Agent ${agent} cannot read files: its rules leave out project.file.read, so this share would give it nothing. Add project.file.read to the agent's rules, then share.`,
    AGENT_CANNOT_READ_FILES,
  );
}

/**
 * Decision AD40 (Drive-style Access Plan A2.12): the code of a general access
 * edit while stored general access is off in the workspace (`path_access` on
 * but not switched since general access shipped). Fail closed: nothing is
 * written, and the role rule stays until the next switch or seed writes the
 * rows.
 */
const GENERAL_ACCESS_NOT_STORED = 'general_access_not_stored';

/** The code of a role's general access deeper than a role row may stand (iam/path-access.ts `isGeneralRoleTree`). */
const GENERAL_ROLE_TOP_FOLDER_ONLY = 'general_role_top_folder_only';

/**
 * PUT the general access of config tree path `path` (A2.12, AD40): the
 * workspace's level on any config path, or a role's on an area folder or an entry directly in `/Config`. The
 * caller passed {@link mayShareConfig}: manage there or an owner or admin, no
 * session, inside its key's scope.
 */
async function setConfigGeneral(caller: Caller, path: string, generalOn: boolean, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  if (!generalOn) {
    fail(
      409,
      'General access is not stored for this workspace yet. Turn path_access off and on again, or ask an operator to run the seed, then set it.',
      GENERAL_ACCESS_NOT_STORED,
    );
  }
  const { drive } = caller;
  if (body.principalType === 'workspace') {
    return { grantId: await setGeneralAccess({ accountId: drive.accountId, projectId: drive.projectId!, path, audience: { type: 'workspace' }, level: body.level, grantedBy: caller.userId }) };
  }
  if (!isGeneralRoleTree(path)) fail(400, `A role's general access is set on ${CONFIG_TREE_FOLDERS.join(', ')} or an entry directly in ${CONFIG_TREE.config} only.`, GENERAL_ROLE_TOP_FOLDER_ONLY);
  // A role id, or a role key (`manager`, a custom role's key): one role, or 404.
  const id = await generalRoleIdOf(drive.accountId, (body.principalId ?? '').trim());
  if (!id) fail(404, 'No role by that id or key in this account that general access may name. Pass the role id.');
  return { grantId: await setGeneralAccess({ accountId: drive.accountId, projectId: drive.projectId!, path, audience: { type: 'role', id }, level: body.level, grantedBy: caller.userId }) };
}

/**
 * `principal` when a grant to it can count in the drive's workspace: a person
 * who reaches the workspace or a team of the account (projects/config-share.ts
 * `configGranteeInWorkspace`); else 400 `grantee_not_in_workspace`. A config
 * share and a Files share (A2.10) take the same principals.
 */
async function granteeInWorkspace(drive: DriveRow, principal: { type: 'user' | 'group'; id: string }): Promise<{ type: 'user' | 'group'; id: string }> {
  // Only a person of the workspace or a team of the account: a grant to anyone else would count for nothing.
  if (!(await configGranteeInWorkspace(drive.accountId, drive.projectId!, principal))) {
    fail(
      400,
      principal.type === 'user' ? 'This person has no access to this workspace. Add them to the workspace first, then share.' : 'No team by that id in this account.',
      'grantee_not_in_workspace',
    );
  }
  return principal;
}

/**
 * PUT access naming a person or a team on a Files folder (`path_access` on,
 * Drive-style Access Plan A2.10): a Files grant, as for an agent. Never from
 * a session (403 `session_cannot_share`, as on a config path); a folder a
 * grant may name (400) outside a reserved name (409); manage there (403
 * `share_needs_manage`; an owner or admin has it); a principal of the
 * workspace (400 `grantee_not_in_workspace`); never over the access Kortix
 * gave them there (409: their own folder). No running session changes:
 * a share with a person never reaches a session (AD12). `/Project` too
 * (decision AD98): a share there raises the level a person's project rights
 * give them, and never lowers it.
 */
const FOLDER_BUSY = 'folder_busy';

/** A path lease of another move or delete covers the path: 409 `folder_busy`. */
function busyAnswer(err: unknown): never {
  if (err instanceof DrivePathBusyError) fail(409, err.message, FOLDER_BUSY);
  throw err;
}

/** AD98: with `path_access` on, a move or a delete runs under a lease on its paths ({@link withDrivePathLease}). */
function underPathLease<T>(caller: Caller, paths: string[], run: () => Promise<T>): Promise<T> {
  if (!caller.subject.pathAccess) return run();
  return withDrivePathLease(caller.drive.driveId, paths, run).catch(busyAnswer);
}

/**
 * With `path_access` on, a share names a file or folder that is there
 * ({@link shareOnlyWhereFolderIs}), anywhere in Files. A drive whose volume
 * was never opened holds no file or folder, so every share there answers 404.
 * Only a Kortix with no Drive storage configured at all (no Platinum) asks
 * nothing: no route there can make a file or a folder, since every storage
 * call answers 503 `drive_storage_unavailable`.
 */
function sharingChecksPath(caller: Pick<Caller, 'subject'>): boolean {
  return !!caller.subject.pathAccess && driveStorageAvailable();
}

/**
 * AD98: with `path_access` on, a share never lands while a move or a delete
 * of its path runs (409 `folder_busy`, {@link writeOutsideDrivePathLeases}),
 * and it lands only on a file or folder that is there (404), as a config path
 * must: no share waits on an empty path for a folder made or moved there
 * later. Asked after the grant is written: a move or a delete that starts
 * after the write reads it under its lease, and one that came before left no
 * folder, so the share takes its grant back.
 */
async function shareOnlyWhereFolderIs(caller: Caller, path: string, write: () => Promise<string>): Promise<string> {
  if (!caller.subject.pathAccess) return write();
  const grantId = await writeOutsideDrivePathLeases(caller.drive.driveId, path, write).catch(busyAnswer);
  if (!sharingChecksPath(caller)) return grantId;
  const there = await readDriveVolume(
    caller.drive,
    (volume) =>
      statVolumeFile(volume, path).then(
        () => true,
        (err) => {
          if (err instanceof DriveStorageError && err.status === 404) return false;
          throw err;
        },
      ),
    () => false,
  ).catch(async (err) => {
    await removeFolderGrant(caller.drive, grantId);
    return withStorage(() => Promise.reject(err));
  });
  if (there) return grantId;
  await removeFolderGrant(caller.drive, grantId);
  return notFound();
}

async function shareFolderWithPerson(c: DriveContext, caller: Caller, path: string, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  await refuseSessionShare(c, caller);
  if (!grantableFolder(path, privateFolders(caller))) fail(400, 'Share a folder inside Files');
  await refuseReservedName(caller, path);
  need(caller, path, 'manage');
  const principal = await granteeInWorkspace(caller.drive, { type: body.principalType as 'user' | 'group', id: (body.principalId ?? '').trim() });
  const grantId = await shareOnlyWhereFolderIs(caller, path, async () => {
    const id = await shareFolderWithPeople({ drive: caller.drive, path, principal, level: contentLevel(body.level), grantedBy: caller.userId });
    // Kortix gave them their access here (a `system` row: their own folder): a share would replace it.
    return id ?? fail(409, `Kortix gives ${principal.type === 'user' ? 'this person' : 'this team'} their access to ${path}, and a share does not change it.`);
  });
  return { grantId };
}

/** DELETE access for a config grant, or a general access row (A2.12). An agent's running sessions take their narrower view (iam/assignments.ts `followAssignment`, A5.2). */
async function unshareConfig(c: DriveContext, caller: Caller, grant: { grantId: string; path: string }): Promise<void> {
  await mayShareConfig(c, caller, grant.path);
  await unshareConfigGrant(caller.drive.accountId, caller.drive.projectId!, grant.grantId);
}

// GET /v1/drives/:driveId/access?path=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/access',
    operationId: 'drives.access.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Who has access to a folder',
    description:
      'The grants on the folder and the ones it inherits from folders above it. ' +
      'A grant Kortix derives on each request has `grantId: null`: no stored row, so `DELETE` cannot remove it. It is the caller\'s own level on `/Project` (from their project rights; a session\'s on `/Project/Memory` too), on a Space\'s folder, a Bot\'s folder or an agent\'s own folder. ' +
      '`grantable` is false for the project folder (`/Project`) and every path in it while Kortix made it or `config_volume` is on, unless `path_access` is on. ' +
      'With `path_access` on, a path of the config tree (`/Config` and below) lists its config grants, and `generalAccess` names the role rule: ' +
      'who holds `action` has `level`; everyone else with project access (a plain member) has `others`: `read` in `/Config/agents`, `none` elsewhere in `/Config`. ' +
      'Once the workspace stores its general access (the `path_access` switch writes it from the roles of that day), `general` lists the general access rows on the path and on every folder above it: ' +
      'everyone in the workspace (`workspace`) or the holders of a role (`role`), each at a level; a person\'s level is the best row that reaches them, and a workspace owner or admin manages every config path. ' +
      '`generalAccess` is deprecated: with `general` present it is computed from it (`level`: the best row\'s level, at least `read`; `others`: the workspace row\'s, as `read` or `none`). Read `general` instead. ' +
      '404 for a config path the served config does not hold.',
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(
        z.object({
          path: z.string(),
          access: AccessSchema,
          grantable: z.boolean(),
          grants: z.array(FolderGrantSchema),
          generalAccess: z
            .object({ action: z.string(), level: LevelSchema, others: z.enum(['read', 'none']) })
            .optional()
            .describe('Deprecated: read `general`. With `general` present it is computed from it.'),
          general: z.array(FolderGeneralAccessRowSchema).optional(),
        }),
        'Folder access',
      ),
      ...errors(400, 401, 404),
    },
  }),
  async (c) => {
    const caller = await loadDriveOnce(c);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    if (configSharePath(caller, path)) return c.json(await configAccessOf(c, caller, path));
    const access = path === '/' ? folderAccess('/', caller.grants, caller.subject) : need(caller, path, 'read');
    const covering = grantsCovering(path, caller.grants, privateFolders(caller)).filter((g) => g.principalId !== caller.session?.principalId);
    const labels = await grantLabels(caller.drive, covering);
    // The project folder is not shared while `path_access` is off (`PUT` answers `project_folder_not_shareable`); read only for a path in it.
    const grantable = grantableFolder(path, privateFolders(caller)) && (caller.subject.pathAccess === true || !(await projectFolderOwnsPath(caller.drive.projectId!, path)));
    return c.json({
      path,
      access,
      grantable,
      // AD82: a folder that takes general access lists its "Can list" rows (none: "No access"). Flag off: absent, as before.
      ...(caller.subject.pathAccess && path !== '/' && generalListFolder(path) ? { general: filesGeneralRows(caller, path) } : {}),
      grants: covering.map((g) => ({
        // A grant Kortix derives per request (`/Project`, a Space, a Bot, an agent's own folder) has no row.
        grantId: g.grantId ?? null,
        path: g.path,
        inherited: g.path !== path,
        system: g.source === 'system',
        principalType: g.principalType,
        principalId: g.principalId,
        label: labels.get(`${g.principalType}:${g.principalId}`) ?? g.principalId,
        level: g.level,
      })),
    });
  },
);

// GET /v1/drives/:driveId/admin-reads?path=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/admin-reads',
    operationId: 'drives.admin_reads.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Admins who opened a person\'s own folder',
    description:
      'Project admins may open every person\'s own folder (`/Users/<name>`). Each admin who did, per day, over the last 90 days, newest first. ' +
      'Only the folder\'s owner and the project\'s admins may read it; any other folder answers an empty list.',
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(
        z.object({
          folder: z.string().nullable(),
          reads: z.array(
            z.object({ adminUserId: z.string(), label: z.string(), day: z.string(), firstAt: z.string(), lastAt: z.string(), opens: z.number() }),
          ),
        }),
        'Admin opens',
      ),
      ...errors(400, 401, 403, 404),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    const folder = personalFolderOf(path);
    if (!folder) return c.json({ folder: null, reads: [] });
    if (folder !== caller.personalFolder) {
      if (!folderVisible(folder, caller.grants, caller.subject)) fail(404, 'File or folder not found');
      if (folderAccess(folder, caller.grants, caller.subject) !== 'manage') fail(403, 'Only the folder\'s owner and project admins see who opened it');
    }
    const reads = await listAdminFolderReads(caller.drive.driveId, folder);
    const admins = await resolveUserIdentities(reads.map((r) => r.adminUserId));
    const label = (id: string) => admins.get(id)?.displayName?.trim() || admins.get(id)?.email || id;
    return c.json({ folder, reads: reads.map((r) => ({ ...r, label: label(r.adminUserId) })) });
  },
);

const ShareBodyFields = z.object({
  path: z.string(),
  /**
   * With `path_access` on, any shareable path: a person (`user`), a team (`group`) or an agent. Off: an agent only
   * (a person reaches a Files folder through an agent they may use). With stored general access, a config path's
   * general access too (A2.12): `workspace` (everyone in the workspace, no `principalId`) on any config path, or `role`
   * (the holders of a role) on `/Config/agents`, `/Config/skills` or `/Config`.
   */
  principalType: z.enum(['user', 'group', 'agent', 'workspace', 'role']),
  /** The agent's name; a person's user id; a team's group id; a role's id or key (`manager`, a custom role's key). None for `workspace`. */
  principalId: z.string().min(1).max(128).optional(),
  /** `list` ("Can list", AD82): general access only (`workspace`, `role`); a person, a team or an agent answers 400 `list_level_general_only`. */
  level: GeneralLevelSchema,
});

const ShareBody = ShareBodyFields.superRefine((body, ctx) => {
  if (body.principalType !== 'workspace' && body.principalId === undefined) ctx.addIssue({ code: 'custom', path: ['principalId'], message: 'Required' });
});

/** The body a share takes with `path_access` off (an agent only): the route's whole schema before config shares. */
const FolderShareBody = ShareBodyFields.extend({ principalType: z.literal('agent'), principalId: z.string().min(1).max(128), level: LevelSchema });

/**
 * The validation of `PUT access`. The schema names every principal a share
 * takes with `path_access` on: a person, a team or an agent. A body with a
 * person or a team goes on: the handler knows the flag, and answers
 * {@link FolderShareBody}'s 400 while it is off ({@link sharePerson}). Any
 * other invalid body answers that 400 here, with no read.
 */
function shareBodyHook(result: { success: boolean; data?: unknown; error?: { issues: readonly unknown[] }; target?: string }, c: DriveContext) {
  if (result.target !== 'json') return defaultHook(result, c);
  const folder = FolderShareBody.safeParse(result.data);
  if (folder.success || result.success) return undefined;
  return defaultHook(folder, c);
}

/**
 * Whether the Drive of the request's `driveId` takes people and teams on a
 * Files folder: its project resolves `path_access` on (A2.10). One read of
 * the drive and one of its project's flags, and no caller is loaded, so the
 * answer while it is off is the one the route gave before. No read under the
 * kill switch (`KORTIX_PATH_ACCESS=off`).
 */
async function folderPeopleSharesOn(c: DriveContext): Promise<boolean> {
  if (pathAccessSwitch() === 'off') return false;
  const driveId = c.req.param('driveId') ?? '';
  const drive = isUuid(driveId) ? await getDrive(driveId) : null;
  return !!drive?.projectId && (await projectDriveState(drive.projectId)).pathAccess;
}

/**
 * PUT access naming a person or a team, only with `path_access` on: on a
 * config tree path a config grant ({@link shareConfig}), on a Files folder a
 * Files grant ({@link shareFolderWithPerson}). Any other outcome answers as
 * the route answered before config shares: {@link FolderShareBody}'s 400. A
 * Files folder with the flag off answers it after the flag read only. So does
 * a Drive or a path the caller cannot load (a 4xx of `loadDrive` or of the
 * path parse): that 400 came before any read, so it tells nothing new.
 */
async function sharePerson(c: DriveContext, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  const folderOnly = () => new HTTPException(400, { res: defaultHook(FolderShareBody.safeParse(body), c) });
  const clientError = (err: unknown) => err instanceof HTTPException && err.status < 500;
  const configPath = isConfigTreePath(normalizeDrivePath(body.path) ?? '');
  // General access (A2.12) on a Files folder: only the workspace's "Can list" row (AD82), with `path_access` on. Any other
  // general body on a Files folder answers as before, with no read.
  const general = body.principalType === 'workspace' || body.principalType === 'role';
  if (general && !configPath && !(body.principalType === 'workspace' && body.level === 'list')) throw folderOnly();
  if (!configPath && !(await folderPeopleSharesOn(c))) throw folderOnly();
  let caller: Caller;
  let path: string;
  try {
    caller = await loadDrive(c);
    path = drivePath(body.path, { allowRoot: false });
  } catch (err) {
    throw clientError(err) ? folderOnly() : err;
  }
  if (configSharePath(caller, path)) return shareConfig(c, caller, path, body);
  if (caller.subject.pathAccess !== true) throw folderOnly();
  if (general) return shareFolderGeneral(c, caller, path);
  return shareFolderWithPerson(c, caller, path, body);
}

/** The general access rows of Files folder `path` for `GET access` (AD82): the "Can list" rows on it and above it. */
function filesGeneralRows(caller: Caller, path: string) {
  return caller.listRows
    .filter((r) => pathWithinFolder(path, r.path))
    .map((r) => ({
      grantId: r.grantId,
      path: r.path,
      inherited: r.path !== path,
      principalType: 'workspace' as const,
      principalId: null,
      label: GENERAL_WORKSPACE_LABEL,
      level: 'list' as const,
      source: r.source === 'seed' ? ('seed' as const) : ('manual' as const),
    }));
}

/** The code of a share at "Can list" with a person, a team or an agent: "Can list" is general access only (AD82). */
const LIST_LEVEL_GENERAL_ONLY = 'list_level_general_only';

/** The code of "Can list" on a Files folder that takes no general access row (a person's own folder, `/Project`, `/Company`, a Space's, an agent's, a Bot's). */
const GENERAL_LIST_NOT_HERE = 'general_list_not_here';

/** A share's level as a content level: "Can list" never reaches here ({@link refuseListToOne} refused it first). */
function contentLevel(level: z.infer<typeof GeneralLevelSchema>): FolderLevel {
  if (level === 'list') fail(400, '"Can list" is general access only', LIST_LEVEL_GENERAL_ONLY);
  return level;
}

/** Refuse a share at "Can list" with one principal (AD82): it shows names to everyone or no one. */
function refuseListToOne(body: { level: string; principalType: string }): void {
  if (body.level === 'list' && body.principalType !== 'workspace' && body.principalType !== 'role') {
    fail(400, '"Can list" is general access: set it for everyone in the workspace. Share with a person, a team or an agent at read, write or manage.', LIST_LEVEL_GENERAL_ONLY);
  }
}

/**
 * PUT "Can list" for everyone in the workspace on Files folder `path`
 * (`path_access` on, decision AD82): one `project` row, `folder-lister`.
 * Its manager sets it, never a session (403 `session_cannot_share`); not on
 * a folder that takes no general access row (400 `general_list_not_here`).
 * "No access" is `DELETE …/access/{grantId}` of the row.
 */
async function shareFolderGeneral(c: DriveContext, caller: Caller, path: string): Promise<{ grantId: string }> {
  await refuseSessionShare(c, caller);
  if (!grantableFolder(path, privateFolders(caller)) || !generalListFolder(path)) {
    fail(400, "General access is set on an ordinary folder in Files: not on a person's own folder, a Space's, an agent's or a Bot's.", GENERAL_LIST_NOT_HERE);
  }
  await refuseReservedName(caller, path);
  need(caller, path, 'manage');
  const grantId = await shareOnlyWhereFolderIs(caller, path, () => setFolderListRow(caller.drive, path, { grantedBy: caller.userId, source: 'manual' }));
  return { grantId };
}

// PUT /v1/drives/:driveId/access
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/access',
    operationId: 'drives.access.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Share a folder',
    description:
      'Adds an agent to a shared Drive (a folder) at `read`, `write` or `manage`: every session of the agent mounts it, and everyone who may use the agent reaches it. The caller needs manage on the folder (403 `share_needs_manage`; moving or deleting a shared folder needs it too). 403 `feature_disabled` while `shared_drives` is off. ' +
      'Sharing again changes the level. Running sessions pick the change up at once. With `path_access` off a Files folder is not shared with a person, a team or the whole project (400); the whole project never is. ' +
      '400 `project_folder_not_shareable` for the project folder (`/Project`) and every path in it while Kortix made it or `config_volume` is on and `path_access` is off: its access follows repository access. With `path_access` on it is shared like any folder (AD98). ' +
      'With `path_access` on, a path of the config tree (`/Config` and below) is shared with a person, a team or an agent: it must exist in the served config (404), ' +
      'the caller needs manage there or must be a workspace owner or admin (403 `share_needs_manage`, as on a Files folder), a workspace key shares only where its scope holds the path\'s write action (403 `key_scope_insufficient`), ' +
      'and a session never shares (403 `session_cannot_share`). A path of an agent or a skill the caller cannot see answers 404. ' +
      'A path in `/Config/agents` takes the access of its agent\'s file (`/Config/agents/<name>.yaml`): 400 `config_path_follows_agent` names it. ' +
      'Once the workspace stores its general access, the same caller sets a config path\'s general access: `principalType: \'workspace\'` (no `principalId`) sets the level of everyone in the workspace on any config path, ' +
      '`principalType: \'role\'` with a role id sets the level of whoever holds that role on `/Config`, `/Config/agents`, `/Config/skills` or a file or folder directly in `/Config` only (400 `general_role_top_folder_only` deeper). ' +
      'The role is the project manager role or a custom role of the account (404 otherwise). Before the workspace stores it: 409 `general_access_not_stored`. On a Files folder either answers the 400 validation error, except "Can list" below. ' +
      'With `path_access` on, `level: \'list\'` ("Can list") shows the names and opens nothing: general access only. `principalType: \'workspace\'` sets it on a config path or on an ordinary Files folder (400 `general_list_not_here` on a person\'s own folder, `/Company`, a Space\'s, an agent\'s or a Bot\'s); `role` on a config path. A person, a team or an agent at `list` answers 400 `list_level_general_only`. ' +
      'With `path_access` on, a Files folder (a Bot\'s folder `/Agents/<agent>` too) is also shared with a person or a team at `read`, `write` or `manage`: the caller needs manage there (403 `share_needs_manage`), a session never shares (403 `session_cannot_share`), ' +
      'and the share counts for its person or team at once but never reaches a session of theirs: a session sees its agent\'s folders and its person\'s own folder. ' +
      'A share never replaces the access Kortix gives a person (their own folder): 409. With `path_access` on, `/Project` and every path in it are shared like any Files folder (decision AD98): a share raises the level a person\'s project rights give them there, workspace owners and admins manage it, and an agent writes there only where a person shared it at `write`. With `path_access` on, a share names a file or folder that exists (404), in `/Project` and elsewhere in Files, as a config path must, and a share on a path a running move or delete holds answers 409 `folder_busy`. ' +
      'A person must reach the workspace (an account owner or admin, a member of an account whose one workspace this is, a project member, or a member of a team with a project grant) and a team must be one of the account: 400 `grantee_not_in_workspace` otherwise. An unknown agent name answers 404. ' +
      'With `path_access` off, a person or team share answers the 400 validation error, as a Files folder takes an agent only. ' +
      'With `path_access` on, a top-level Drive folder whose name looks like `Agents`, `Skills` or `Config` (another case, a lookalike) is the config tree\'s: 409 `files_reserved_name_taken`.',
    ...auth,
    request: { params: DriveParams, body: { required: true, content: { 'application/json': { schema: ShareBody } } } },
    responses: {
      200: json(z.object({ grantId: z.string(), pendingSessions: z.number().optional() }), 'Shared'),
      ...errors(400, 401, 403, 404, 409),
    },
  }),
  async (c) => {
    const body = c.req.valid('json') as z.infer<typeof ShareBody>;
    refuseListToOne(body);
    if (body.principalType !== 'agent') return c.json(await sharePerson(c, body));
    const caller = await loadDrive(c);
    const path = drivePath(body.path, { allowRoot: false });
    if (configSharePath(caller, path)) return c.json(await shareConfig(c, caller, path, body));
    if (!grantableFolder(path, privateFolders(caller))) fail(400, 'Share a folder inside Files');
    await refuseReservedName(caller, path);
    // Read only for a path in the project folder: sharing elsewhere runs no new query. With `path_access` on it is shared like any folder (A2.7).
    if (!caller.subject.pathAccess && (await projectFolderOwnsPath(caller.drive.projectId!, path))) {
      fail(
        400,
        `Kortix manages who reaches ${PROJECT_FOLDER_DIR}: it follows repository access, so no folder in it is shared. Share a folder outside it.`,
        PROJECT_FOLDER_NOT_SHAREABLE,
      );
    }
    need(caller, path, 'manage');
    await refuseSessionFileShare(c, caller);
    const { drive } = caller;
    if (!(await sharedDrivesOn(drive.projectId!))) return c.json(featureDisabledBody('shared_drives'), 403);
    const name = (body.principalId ?? '').trim();
    if (!name) fail(400, 'Name the agent');
    // The agent must be one the project declares (or one that already ran), and one the caller sees.
    const principalId = (await shareAgentIdentity(caller, name)) ?? fail(404, 'No agent by that name in this project');
    const grantId = await shareOnlyWhereFolderIs(caller, path, () =>
      setFolderGrant({
        drive,
        path,
        principal: { type: 'agent', id: principalId },
        level: contentLevel(body.level),
        grantedBy: caller.userId,
      }),
    );
    const pendingSessions = await enforceProjectMounts(drive);
    return c.json({ grantId, ...(pendingSessions ? { pendingSessions } : {}) });
  },
  (result, c) => shareBodyHook(result, c),
);

// DELETE /v1/drives/:driveId/access/:grantId
drivesApp.openapi(
  createRoute({
    method: 'delete',
    path: '/{driveId}/access/{grantId}',
    operationId: 'drives.access.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Stop sharing a folder with someone',
    description:
      'Running sessions that no longer reach the folder lose it at once; later ones never mount it. The caller needs manage where the grant is (403 `share_needs_manage`). ' +
      'With `path_access` on, a share of a Files folder with a person or a team is removed the same way, and counts for them no more on their next request. ' +
      'With `path_access` on, a config grant (a path in `/Config`) is removed the same way; a removed agent grant narrows the config of the agent\'s running sessions to their new view. ' +
      'A stored general access row (`general` of `GET access`) is removed the same way: its audience keeps what another row gives it, else none there.',
    ...auth,
    request: { params: z.object({ driveId: z.string(), grantId: z.string() }) },
    responses: {
      204: { description: 'Removed' },
      202: json(PendingSchema, 'Removed; running sessions not yet in line'),
      ...errors(400, 401, 403, 404, 409),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const grantId = c.req.param('grantId');
    const grant = isUuid(grantId) ? caller.grants.find((g) => g.grantId === grantId) : undefined;
    if (!grant && caller.subject.pathAccess && isUuid(grantId)) {
      // AD82: a Files folder's "Can list" row: "No access" for everyone in the workspace there.
      const listRow = caller.listRows.find((r) => r.grantId === grantId);
      if (listRow) {
        await refuseSessionShare(c, caller);
        need(caller, listRow.path, 'manage');
        await removeFolderGrant(caller.drive, grantId);
        return c.body(null, 204);
      }
      const config = (await configGrantById(caller.drive.projectId!, grantId)) ?? (await configGeneralRowById(caller.project.row, grantId));
      if (config) {
        await unshareConfig(c, caller, config);
        return c.body(null, 204);
      }
    }
    if (!grant) fail(404, 'Grant not found');
    if (grant.source === 'system' && grant.principalType === 'user' && personalFolderOf(grant.path) === grant.path) {
      fail(400, 'A person always has their own folder');
    }
    need(caller, grant.path, 'manage');
    await refuseSessionFileShare(c, caller);
    await removeFolderGrant(caller.drive, grantId);
    const pendingSessions = await enforceProjectMounts(caller.drive);
    // 202: the grant is gone, but a running session still mounts the folder
    // until its detach lands (retried by the drive worker, refused at the API meanwhile).
    if (pendingSessions) return c.json({ pendingSessions }, 202);
    return c.body(null, 204);
  },
);

// GET /v1/drives/:driveId/agents/:agentName/mounts
const AgentMountSchema = z.object({
  /** The Files folder, e.g. `/Sales`. */
  path: z.string(),
  /** Where a session sees it, e.g. `/drives/sales`. */
  mountPath: z.string(),
  readOnly: z.boolean(),
  /**
   * `agent`: a shared Drive added to the agent. `own`: the agent's own folder
   * (`/Agents/<agent>` at `/drives/agent`, flag `kortix_v2_ux`), mounted by the
   * platform and never through a grant. `project` is never sent (nothing is
   * shared with the whole project).
   */
  via: z.enum(['agent', 'project', 'own']),
  /** The agent's grant on this folder, to change or remove. */
  grantId: z.string().optional(),
  level: LevelSchema,
});

const MountPlanSchema = z.object({ mounts: z.array(AgentMountSchema), skipped: z.array(z.string()), slots: z.number() });

/**
 * The folders a new session of `agentName` mounts, planned as a boot plans
 * them: the shared Drives added to it (`shared_drives` on) and, with
 * `kortix_v2_ux` on, its own folder (a primary agent whose switch is on). None
 * without an agent (nothing mounts through the project). Lists only folders
 * the caller may see.
 */
async function mountPlan(c: DriveContext, agentName: string | null) {
  const caller = await loadDrive(c);
  const { drive } = caller;
  const slots = await sandboxMountLimit();
  if (!agentName) return { mounts: [], skipped: [], slots };
  const state = await projectDriveState(drive.projectId!);
  const agentFolder = state.kortixBot ? await agentOwnFolder(drive.projectId!, agentName) : null;
  if (!state.sharedDrives && !agentFolder) return { mounts: [], skipped: [], slots };
  const [grants, agentId]: [FolderGrant[], string | null] = state.sharedDrives
    ? await Promise.all([listFolderGrants(drive), projectAgentServiceAccount(drive.projectId!, agentName)])
    : [[], null];
  const candidates = sessionMountCandidates(grants, {
    agentId,
    owner: null,
    groupIds: new Set(),
    own: null,
    channelFolder: null,
    privateChannelFolders: privateFolders(caller),
    projectFolderMade: caller.subject.projectFolderMade,
    pathAccess: caller.subject.pathAccess,
    oneTree: caller.subject.oneTree,
    agentFolder,
  });
  const plan = planFolderMounts(candidates, slots, privateFolders(caller));
  const agentGrant = (path: string) =>
    agentId ? grants.find((g) => g.principalType === 'agent' && g.principalId === agentId && g.path === path) : undefined;
  return {
    mounts: plan.mounts
      .filter((m) => folderVisible(m.path, caller.grants, caller.subject))
      .map((m) => {
        const grant = agentGrant(m.path);
        const level = candidates
          .filter((x) => x.path === m.path)
          .reduce<FolderLevel>((acc, x) => (RANK_OF[x.level] > RANK_OF[acc] ? x.level : acc), 'read');
        return {
          path: m.path,
          mountPath: m.mountPath,
          readOnly: m.readOnly,
          via: m.path === agentFolder && m.mountPath === AGENT_MOUNT_PATH ? ('own' as const) : ('agent' as const),
          ...(grant?.grantId ? { grantId: grant.grantId } : {}),
          level,
        };
      }),
    skipped: plan.skipped.filter((path) => folderVisible(path, caller.grants, caller.subject)),
    slots,
  };
}

drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/mounts',
    operationId: 'drives.mounts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The folders every session mounts',
    description:
      "Always empty: nothing mounts in every session of the project. Each agent's sessions mount its Drive and the folders granted to it (`/agents/{agentName}/mounts`); a person's own folder joins the sessions they start.",
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(MountPlanSchema, 'Project mounts'), ...errors(401, 404) },
  }),
  async (c) => c.json(await mountPlan(c, null)),
);

drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/agents/{agentName}/mounts',
    operationId: 'drives.agents.mounts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The folders an agent mounts',
    description:
      "The Files folders a new session of this agent mounts, where, and read-only or not: the shared Drives added to it (`shared_drives` on) and, with `kortix_v2_ux` on, its own folder `/Agents/{agentName}` at `/drives/agent` (`via: own`, a primary agent whose folder switch is on), planned the way a session boots (a folder inside a mounted one at the same level or less is not mounted twice). A person's own folder joins a session they start and is not listed; a folder shared with a person or a team never joins their sessions. `skipped` names folders past the sandbox's mount slots.",
    ...auth,
    request: { params: DriveParams.extend({ agentName: z.string().min(1).max(128) }) },
    responses: { 200: json(MountPlanSchema, 'Agent mounts'), ...errors(401, 404) },
  }),
  async (c) => c.json(await mountPlan(c, c.req.param('agentName') ?? '')),
);

const RANK_OF: Record<FolderLevel, number> = { read: 1, write: 2, manage: 3 };

// GET /v1/drives/:driveId/principals
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/principals',
    operationId: 'drives.principals.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Who a folder can be shared with',
    description:
      'The account’s people and teams the caller may see, and the project’s agents. With `path_access` on, only the people who reach the workspace: the ones a share takes (`grantee_not_in_workspace` otherwise), and the agents the caller sees: a share with any other answers 404.',
    ...auth,
    request: { params: DriveParams },
    responses: {
      200: json(
        z.object({
          people: z.array(z.object({ id: z.string(), label: z.string() })),
          teams: z.array(z.object({ id: z.string(), label: z.string() })),
          agents: z.array(z.object({ id: z.string(), label: z.string() })),
        }),
        'Principals',
      ),
      ...errors(401, 404),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const { drive, subject } = caller;
    const [principals, visible, agentSeen] = await Promise.all([
      shareablePrincipals(drive),
      visibleDirectory(await actorOf(c, drive.accountId)),
      agentSeenBy(caller),
    ]);
    const { agentNames } = principals;
    const seen = principals.members.filter((id) => !visible.userIds || visible.userIds.has(id));
    // With `path_access` on a share takes only a person who reaches the workspace (A2.10): list those.
    const reach = subject.pathAccess ? await peopleReachingWorkspace(drive, seen) : null;
    const members = reach ? seen.filter((id) => reach.has(id)) : seen;
    const teams = principals.teams.filter((t) => !visible.groupIds || visible.groupIds.has(t.id));
    const emails = await userEmails(members);
    const agents = [...new Set([...(await projectAgentNames(drive.projectId!)), ...agentNames].filter((name) => name && agentSeen(name)))].sort();
    return c.json({
      people: members.map((id) => ({ id, label: emails.get(id) ?? id })),
      teams: teams.map((t) => ({ id: t.id, label: t.name })),
      agents: agents.map((name) => ({ id: name, label: name })),
    });
  },
);

// ─── Conflicts and versions ───────────────────────────────────────────────

// GET /v1/drives/:driveId/conflicts
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/conflicts',
    operationId: 'drives.conflicts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List open conflict copies',
    description:
      'Files Kortix kept beside the original when two writers changed it at once, named `<name> (conflict <date> <time>)<ext>`, in folders the caller can see.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(z.object({ conflicts: z.array(DriveConflictSchema) }), 'Open conflicts'), ...errors(401, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const rows = (await openConflictRows(caller.drive.driveId)).filter(
      (r) => levelAt(caller, r.path) !== 'none',
    );
    return c.json({
      conflicts: rows.map((r) => ({
        conflictId: r.conflictId,
        path: r.path,
        originalPath: r.originalPath,
        detectedAt: r.detectedAt.toISOString(),
      })),
    });
  },
);

// POST /v1/drives/:driveId/conflicts/:conflictId/dismiss
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/conflicts/{conflictId}/dismiss',
    operationId: 'drives.conflicts.dismiss',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Dismiss a conflict notice',
    description: 'Hides the notice and keeps the copy.',
    ...auth,
    request: { params: z.object({ driveId: z.string(), conflictId: z.string() }) },
    responses: { 204: { description: 'Dismissed' }, ...errors(401, 403, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const conflictId = c.req.param('conflictId');
    if (!isUuid(conflictId)) fail(404, 'Conflict not found');
    const row = await driveConflict(caller.drive.driveId, conflictId);
    if (!row) fail(404, 'Conflict not found');
    need(caller, row.path, 'write');
    await dismissConflict(conflictId, caller.userId);
    return c.body(null, 204);
  },
);

/**
 * The restore floor compares a storage commit's time (Platinum's clock) with a
 * channel's `updated_at` (the API's clock), and a conversion's folder move
 * commits just before `updated_at` is written. A version within this margin
 * after the floor is refused too, so a storage clock up to 10 minutes ahead
 * cannot let the last pre-conversion version through.
 * ponytail: a wall-clock margin; record the conversion's commit id if versions
 * right after a channel change must be restorable.
 */
const RESTORE_CLOCK_MARGIN_MS = 10 * 60_000;

/**
 * A restore is one whole-volume version: it rewrites every private channel's
 * folder and can bring a converted channel's files back into a public channel's folder.
 * While the project has a private channel, only an admin who is a member of
 * every one may restore (403), and only to a version newer than each private
 * channel's last change (its creation, conversion or rename: 409
 * `restore_crosses_private_channel`).
 */
async function refuseRestoreAcrossPrivateChannels(caller: Caller, versionId: string, versionNotFound: () => never): Promise<void> {
  const channels = await privateChannelRows(caller.drive.projectId!);
  if (channels.length === 0) return;
  const folders = new Set(channels.flatMap((ch) => (ch.folder ? [ch.folder] : [])));
  const visible = new Set(caller.grants.map((g) => privateChannelFolderOf(g.path, folders)).filter(Boolean));
  if (channels.some((ch) => ch.folder && !visible.has(ch.folder))) {
    fail(403, 'Restoring Files would rewrite a private channel you are not in. Ask a member of every private channel.', 'restore_crosses_private_channel');
  }
  const commits = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeCommits(volume), () => []));
  const target = commits.find((commit) => commit.id === versionId);
  if (!target) versionNotFound();
  const newest = Math.max(...channels.map((ch) => ch.updatedAt.getTime()));
  if (Date.parse(target!.created_at) < newest + RESTORE_CLOCK_MARGIN_MS) {
    fail(409, 'This version is older than a private channel’s last change: restoring it could bring that channel’s files back where others can read them.', 'restore_crosses_private_channel');
  }
}

/**
 * While the config tree shows, a restore to a version whose top level holds
 * a name it takes (`config`, any case) answers 409
 * `files_reserved_name_taken`, naming the folders (decision AD30,
 * drives/reserved-names.ts). One listing of `/` at the version, only then.
 */
async function refuseRestoreOfReservedNames(caller: Caller, versionId: string): Promise<void> {
  if (!(await configTreeShown(caller.project.row))) return;
  const top = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeFiles(volume, '/', false, undefined, versionId), () => []));
  const folders = reservedNamesIn({ top, grants: [] });
  if (folders.length) fail(409, reservedNameMessage(folders), FILES_RESERVED_NAME_CODE, { folders });
}

/**
 * A restore rewrites the project folder with the rest of Files: once the
 * import made it (drives/project-folder.ts), only a caller who may write it
 * restores (403 `restore_crosses_project_folder`). With `config_volume` off
 * nobody writes it, so nobody restores until the flag is on again.
 */
function refuseRestoreAcrossProjectFolder(caller: Caller): void {
  // With one tree `/Project` is a backup nobody reaches; who may restore Files restores it with the rest.
  if (!caller.subject.projectFolderMade || caller.subject.oneTree) return;
  if (folderAccessAtLeast(folderAccess(PROJECT_FOLDER_DIR, caller.grants, caller.subject), 'write')) return;
  fail(
    403,
    caller.subject.pathAccess
      ? `Restoring Files would rewrite ${PROJECT_FOLDER_DIR}, which you cannot write. Ask someone who may write all of it, a workspace owner or admin.`
      : `Restoring Files would rewrite ${PROJECT_FOLDER_DIR}, which you cannot write: it follows repository access. Ask someone who may push the workspace's repository.`,
    'restore_crosses_project_folder',
  );
}

/**
 * A restore rewrites every person's own folder too (`/Users/<name>`). Those
 * are private from admins unless the account's owner turned on oversight
 * (`subject.adminPeople`), so without it an admin may restore only a Drive
 * that holds no other person's folder (403 `restore_crosses_people_folders`).
 */
function refuseRestoreAcrossPeopleFolders(caller: Caller): void {
  if (caller.subject.adminPeople) return;
  const othersFolder = caller.grants.some(
    (g) => g.source === 'system' && g.principalType === 'user' && personalFolderOf(g.path) === g.path && g.path !== caller.personalFolder,
  );
  if (othersFolder) {
    fail(403, "Restoring Files would rewrite other people's own folders. A workspace owner can let admins open them in Workspace settings → General.", 'restore_crosses_people_folders');
  }
}

// GET /v1/drives/:driveId/versions
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/versions',
    operationId: 'drives.versions.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_WRITE,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List the project’s Files versions, newest first',
    description: 'Project admins only: a version is the whole drive.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(z.object({ versions: z.array(DriveVersionSchema) }), 'Versions'), ...errors(401, 403, 404, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    if (!caller.subject.admin) fail(403, 'Only a project admin can see versions of Files');
    const commits = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeCommits(volume), () => []));
    return c.json({
      versions: commits.map((commit) => ({
        id: commit.id,
        createdAt: commit.created_at,
        kind: versionKind(commit.kind),
        author: versionAuthor(commit),
        changes: {
          changed: Number(commit.stats?.changed_paths ?? 0),
          deleted: Number(commit.stats?.deleted_paths ?? 0),
        },
      })),
    });
  },
);

// POST /v1/drives/:driveId/restore
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/restore',
    operationId: 'drives.restore',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_WRITE,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Restore the project’s Files to a version',
    description:
      'Project admins only. Adds a new version whose files equal the chosen one. Later versions stay in the history. ' +
      'With a private channel in the project: an admin outside one gets 403 and a version older than a private channel’s last change gets 409, both `restore_crosses_private_channel`. ' +
      'While the Drive holds another person’s own folder, an admin without the account’s oversight policy gets 403 `restore_crosses_people_folders`. ' +
      'Once the project folder import made `/Project`: an admin who cannot write it gets 403 `restore_crosses_project_folder`. ' +
      'With `path_access` on, a version whose top level holds `Agents`, `Skills` or `Config` (any case) gets 409 `files_reserved_name_taken` naming them: those names show the config.',
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ versionId: z.string().min(1) }) } } },
    },
    responses: { 204: { description: 'Restored' }, ...errors(400, 401, 403, 404, 409, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    if (!caller.subject.admin) fail(403, 'Only a project admin can restore Files');
    const { versionId } = c.req.valid('json') as { versionId: string };
    if (versionId === 'head' || !/^[A-Za-z0-9_-]{1,128}$/.test(versionId)) fail(400, 'Invalid version');
    const versionNotFound = (): never => fail(404, 'Version not found');
    refuseRestoreAcrossProjectFolder(caller);
    await refuseRestoreAcrossPrivateChannels(caller, versionId, versionNotFound);
    refuseRestoreAcrossPeopleFolders(caller);
    await refuseRestoreOfReservedNames(caller, versionId);
    try {
      await readDriveVolume(caller.drive, (volume) => restoreVolume(volume, versionId), versionNotFound);
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) versionNotFound();
      if (err instanceof DriveStorageError) fail(err.status, err.message, err.code);
      throw err;
    }
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    return c.body(null, 204);
  },
);
