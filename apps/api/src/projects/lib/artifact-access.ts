/**
 * The access check of the Artifact routes, shared by every route file that
 * acts on an Artifact (`routes/artifacts.ts`): a route module never imports
 * another route module.
 *
 * Per route, for the caller's role AND an agent's `kortix_permissions` grant:
 *   read    project.artifact.read
 *   write   project.artifact.write
 * On top, per Artifact: view needs `artifactSight` (its sharing, and for one
 * in `/Project` while Kortix owns it, read access to its path in Files; with
 * `path_access` on, for any other its publisher's read access to it: without
 * it only its publisher finds it, and only its metadata); `write`
 * needs write access to its path in Files, or a share to edit (`edit_user_ids`,
 * while its granter writes its path in Files); `manage` needs its creator or
 * project.artifact.manage. An Artifact the caller may not view answers 404,
 * never 403.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { agentListAllows, getAgentGrant } from '../../iam/agent-scope';
import { actorFor } from '../../middleware/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { adminRuleReaches, agentGrantWithoutSession } from '../../drives/caller-grants';
import { privateChannelFoldersFor, sessionPrivateChannelFolder } from '../../drives/service';
import { driveStorageAvailable } from '../../drives/volumes';
import { movedArtifact, type MovedLevel } from '../../artifacts/moved';
import { artifactSight, canManage, getArtifact, mayWrite, type Viewer } from '../../artifacts/service';
import { configTreeAccess, loadConfigTree } from '../config-tree';
import { assertProjectCapability, configTreeCallerOf, loadProjectForUser, projectCapabilityAllowed } from './access';
import type { ProjectRow } from './serializers';

/**
 * Load the project and assert the read or write leaf. Artifacts are paths in
 * Files: a Kortix that stores no Drive answers 403 `feature_disabled`.
 */
export async function authorizeArtifactCaller(c: Context, projectId: string, mode: 'read' | 'write') {
  // Loaded for read: the leaves below are the gate ('session' would assert
  // project.session.start, which artifacts do not use).
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { ok: false as const, response: c.json({ error: 'Not found' }, 404) };
  // A token that acts for an agent grant with no session reaches no Files, so no artifact (they live in Files).
  if (await agentGrantWithoutSession((await actorFor(c, loaded.row.accountId)) ?? null, callerKortixSessionId(c))) {
    return { ok: false as const, response: c.json({ error: 'Not found' }, 404) };
  }
  if (!driveStorageAvailable()) {
    return { ok: false as const, response: c.json({ error: 'Artifacts live in the Drive, and this Kortix stores no Drive.', code: 'feature_disabled', feature: 'artifacts' }, 403) };
  }
  const can = async (leaf: string) => agentListAllows(getAgentGrant(c), leaf) && projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, leaf);
  const action = mode === 'read' ? PROJECT_ACTIONS.PROJECT_ARTIFACT_READ : PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
  const [projectWrite, manageAny, artifactWrite] = await Promise.all([
    can(PROJECT_ACTIONS.PROJECT_WRITE),
    can(PROJECT_ACTIONS.PROJECT_ARTIFACT_MANAGE),
    mode === 'write' ? Promise.resolve(true) : can(PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE),
  ]);
  // A private channel's files: only its members, and a session token only from its own thread (the one Drive rule).
  const bound = callerKortixSessionId(c);
  const [folders, channelFolder] = await Promise.all([
    privateChannelFoldersFor(projectId, loaded.userId as string, bound),
    bound ? sessionPrivateChannelFolder(bound) : Promise.resolve(null),
  ]);
  const peopleGrants = resolveFeatureFlag(loaded.row.metadata, 'path_access');
  const viewer: Viewer = {
    userId: loaded.userId as string,
    peopleGrants,
    // The admin rule of Files, as the Drive routes ask it: never for a session that acts as its agent (AD12).
    projectWrite: projectWrite && adminRuleReaches({ actor: await actorFor(c, loaded.row.accountId), bound, pathAccess: peopleGrants }),
    manageAny,
    artifactWrite,
    // Artifact editors graduated (2026-12-21): a share to edit always counts.
    editShares: true,
    canvas: resolveFeatureFlag(loaded.row.metadata, 'canvas'),
    privateFolders: folders.visible,
    allPrivateFolders: folders.all,
    channelFolder,
    // `/Project` follows repository access as in the Drive routes: a session's level, or the person's project rights.
    boundSessionId: bound,
    projectRights: (action) => projectCapabilityAllowed(c, loaded.userId as string, loaded.row.accountId, projectId, action),
    ...(resolveFeatureFlag(loaded.row.metadata, 'config_one_tree') ? { movedLevel: movedLevelOf(c, loaded.row, loaded.userId as string) } : {}),
  };
  return { ok: true as const, loaded, viewer, can };
}

/** The caller's level on a `/Config` path, as the Files tree answers it. The tree loads on the first artifact there. */
function movedLevelOf(c: Context, row: ProjectRow, userId: string): MovedLevel {
  let tree: ReturnType<typeof loadConfigTree> | undefined;
  return async (path) => {
    tree ??= (async () => {
      const actor = await actorFor(c, row.accountId);
      return actor ? loadConfigTree(row, configTreeCallerOf(c, row, actor, userId)) : null;
    })();
    const loaded = await tree;
    // An agent session without repository access sees no config folder (the Files routes answer it 403).
    return loaded?.repository ? configTreeAccess(loaded, path) : 'none';
  };
}

/**
 * The caller's artifact read access ({@link authorizeArtifactCaller} `read`),
 * or null when it has none here: no `project.artifact.read` (for the role or
 * the agent's grant), no Drive, no project. For a caller that hands artifacts
 * over (`kortix board post --artifact`): a refusal is the caller's answer to
 * give, never a 403 of its own. Any other error still throws.
 */
export async function artifactReaderOf(c: Context, projectId: string): Promise<Viewer | null> {
  try {
    const access = await authorizeArtifactCaller(c, projectId, 'read');
    return access.ok ? access.viewer : null;
  } catch (error) {
    if (error instanceof HTTPException && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

/**
 * The Artifact the caller may view (`artifactSight`, 404 otherwise). `read` is
 * its metadata; `content` its files and history, 404 while it is unpublished
 * (`unpublished`: its publisher no longer reads its path, A4.4). `write` also
 * needs write access to its path in Files or a share to edit; `manage` needs the creator or
 * project.artifact.manage.
 */
export async function loadArtifactForCaller(
  c: Context,
  projectId: string,
  artifactId: string,
  mode: 'read' | 'content' | 'pin' | 'write' | 'manage',
) {
  // Read next to the caller's access, used only after it: a refused caller learns nothing of the row.
  const reading = getArtifact(projectId, artifactId);
  reading.catch(() => undefined);
  const access = await authorizeArtifactCaller(c, projectId, mode === 'read' || mode === 'content' || mode === 'pin' ? 'read' : 'write');
  if (!access.ok) return access;
  const stored = await reading;
  const row = stored && access.viewer.movedLevel ? movedArtifact(stored, access.viewer.movedLevel) : stored;
  const sight = row ? await artifactSight(row, access.viewer) : 'hidden';
  if (!row || sight === 'hidden' || (sight === 'unpublished' && mode === 'content')) {
    return { ok: false as const, response: c.json({ error: 'Artifact not found' }, 404) };
  }
  if (mode === 'manage' && !canManage(row, access.viewer)) {
    return { ok: false as const, response: c.json({ error: 'Only its creator or a workspace manager can change how this artifact is shared', code: 'artifact_read_only' }, 403) };
  }
  if (mode === 'write' && !(await mayWrite(row, access.viewer))) {
    return { ok: false as const, response: c.json({ error: 'You can only view this artifact: its files are not writable for you in Files', code: 'artifact_read_only' }, 403) };
  }
  return { ...access, row, unpublished: sight === 'unpublished' };
}
