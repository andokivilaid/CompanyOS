/**
 * The seed of Drive-style access (Drive-style Access Plan A2.3, decision
 * AD11): each agent's live config rule, frozen into config grants.
 *
 * With `path_access` on and the workspace seeded, an agent's level at a
 * config path is its config grants only (`configAccessLevel`,
 * iam/path-access.ts): its `kortix_permissions` no longer move a path (T10).
 * The seed writes the grants that give every declared agent the level its
 * live rule gives it now, but for the other agents' files (decision AD56):
 * - `/Config/agents`: manage with `project.agent.write` and automerge, read with
 *   `project.agent.write` alone, else no row: the agent reads its own file;
 * - `/Config/agents/<agent>.yaml`: read (the agent's own file, AD19);
 * - `/Config/skills`: write with `project.skill.write` and automerge, read with
 *   `project.file.read`, else none;
 * - `/Config`: the same with `project.file.write`.
 * "May" is IAM's answer for the agent (`agentPrincipalMay`: its list ∩ its
 * ceiling); automerge is the flag `change_request_automerge` and
 * `project.config.automerge` (trap T3: an agent held today stays held).
 *
 * Runs in the switch of `path_access` to on, after the split and before the
 * flag write (feature-flags/write.ts): a failure keeps the flag off. Runs on
 * every off→on. The operator script `apps/api/scripts/path-access-seed.ts`
 * runs it once for a workspace that is on already.
 *
 * Idempotent, inside the project's config grant lock: it upserts the rows it
 * derives (`source = 'seed'`), deletes the seed rows it no longer derives
 * (an agent removed, a level gone), and never touches a (principal, path)
 * that holds a row of another source: a person's share (`manual`) or a row
 * Kortix wrote for an agent's creator (`system`) (T20). A second run changes
 * nothing. It deletes the grants of any source that hold nothing any more
 * ({@link pruneStaleConfigGrants}). Then it writes the project marker
 * `path_access_seed = { version, at }`: without it the live agent rule
 * stays (T12).
 *
 * My Kortix is not seeded: it acts as its person, capped at read (OQ1).
 *
 * General access (Drive-style Access Plan A2.12, decisions AD38, AD40, AD43):
 * the first seed that finds no `general` in the marker also writes the
 * general access rows that hold today's roles (iam/path-access.ts
 * `generalSeedRows`): the workspace row from the built-in member role, and
 * a row per top folder for the project manager role and each custom role of
 * the account where its rule is above the workspace's. Then it writes
 * `general: true` into the marker, and a person's rule is their stored
 * general access from then on. A later seed leaves the general rows alone:
 * after the switch only a person who manages a path changes them. A row of a
 * role that no longer exists goes with the stale grants. A dry run also
 * names each person whose stored level would differ from their live rule
 * ({@link GeneralAccessDiff}).
 *
 * A workspace created while `path_access` is on ({@link startPathAccess},
 * decision AD55) starts closed instead: no general access row, so only the
 * account's owners and admins, and its creator, reach its config until
 * someone shares it. A workspace switched on later keeps its people's access.
 */
import { PROJECT_FOLDER_DIR, isMyKortixAgentName } from '@kortix/shared';
import { toLegacyAction } from '@kortix/shared/workspace-actions';
import { eq } from 'drizzle-orm';
import type { AgentGrant } from '@kortix/db';
import { workspaceFolderOf } from '../drives/project-folder';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { actorForUser } from '../iam/actor';
import { bindAgentDefaultRolesFor } from '../iam/agent-default-role';
import { agentPrincipalMay, authorize, configAudienceOf } from '../iam/authorize';
import { PROJECT_ACTIONS } from '../iam/actions';
import { CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS, isConfigRoleAudience } from '../iam/assignments';
import { loadSystemRoles } from '../iam/catalog';
import { accountCustomRoles, roleActionRows } from '../iam/role-read';
import {
  type AgentSeedLevels,
  agentSeedGrants,
  agentSeedLevels,
  CONFIG_PATH_ACTION_WARNING,
  CONFIG_TREE,
  CONFIG_TREE_FOLDERS,
  CONFIG_TREE_ROOT,
  configAreaProbe,
  configRestTrees,
  type GeneralAccessRow,
  type GeneralListRow,
  type GeneralSeedRow,
  generalAccessFor,
  generalSeedRows,
  levelTreeSources,
  LIVE_RULE_ACTIONS,
  listConfigGrants,
  listConfigRows,
  listGeneralAccess,
  liveTopLevels,
  PATH_ACCESS_RECONCILE_KEY,
  PATH_ACCESS_SEED_KEY,
  generalAccessOn,
  pathAccessGeneralOf,
  pathAccessListOf,
  pathAccessSeedOf,
  pathAccessStartedClosed,
  type PathLevel,
  pathDecidingActions,
  personRule,
  removeConfigGrant,
  setConfigGrant,
  treePath,
  withConfigGrantLock,
} from '../iam/path-access';
import { type FolderGrant, generalListFolder } from '../drives/folders';
import { logger } from '../lib/logger';
import { activeAgentServiceAccountId, ensureAgentServiceAccount, serviceAccountsAmong } from '../repositories/service-accounts';
import { groupRows } from '../iam/group-read';
import { accountMemberJoinRows, workspaceMembersAmong } from '../iam/membership-read';
import { metadataMerge, metadataMergeSubtree, projectsView, updateProjectRows } from '../workspaces/rows';
import { agentFilePath } from './agent-files';
import { AgentSplitRefusedError, splitAgentsForPathAccess } from './agent-split';
import { grantsByAgent, grantsOfManifestText } from './agents/grants';
import { loadProjectAgents } from './agents/parse';
import { configReaderAt } from './config-source';
import { findConfigVolume, listConfigTopEntries, statConfigPath } from './config-volume';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import type { ProjectRow } from './lib/serializers';

/** What one seed did, or (dry run) would do. */
export interface PathAccessSeedResult {
  /** The config volume version the agents were read at. */
  version: string;
  /** The agents seeded (My Kortix excluded). */
  agents: number;
  inserted: number;
  /** Seed rows whose level changed. */
  updated: number;
  /** Seed rows no longer derived (an agent removed, a level gone). */
  deleted: number;
  /** (agent, path) pairs a row of another source holds: left as they are (T20). */
  kept: number;
  /**
   * Grants of any source deleted as stale ({@link pruneStaleConfigGrants}):
   * on a path the config no longer holds, or to an agent it no longer
   * declares; and general access rows on such a path, or of a deleted role.
   */
  pruned: number;
  /** When the workspace was first seeded: this seed's time, or the first seed's for a later one. */
  seededAt: string;
  /** The workspace was seeded before: this seed moved the version only. */
  reseed: boolean;
  /** False for a dry run: nothing was written, no service account made. */
  applied: boolean;
  /**
   * General access (A2.12): the rows this seed wrote, or (dry run) would
   * write; 0 when the marker has `general` already: only a person who
   * manages a path changes them after the first seed.
   */
  general: { inserted: number; updated: number; deleted: number; kept: number; written: boolean };
  /** Dry run only: each person whose stored general access would differ from their live rule at a top folder. */
  generalDiffs?: GeneralAccessDiff[];
  /** The "Can list" step (AD82, {@link seedListAccess}); absent when it ran before. */
  list?: ListAccessSeedResult;
}

/** What the "Can list" step did, or (dry run) would do ({@link seedListAccess}). */
export interface ListAccessSeedResult {
  /** `/Config`: `added` a workspace row at "Can list"; `kept` a workspace row there already (any level); `off`: stored general access is off. */
  config: 'added' | 'kept' | 'off';
  /** Top-level Files folders that get a row at "Can list" now. */
  filesAdded: number;
  /** Top-level Files folders that hold one already. */
  filesKept: number;
  /** False for a dry run: nothing written, the marker unchanged. */
  applied: boolean;
}

/** One person whose stored general access differs from their live rule at a top folder (the dry run's report). */
export interface GeneralAccessDiff {
  userId: string;
  path: string;
  live: PathLevel;
  stored: PathLevel;
}

/** One agent's derived rows: its service account (null in a dry run before it has one) and each (path, level). */
interface AgentSeed {
  agent: string;
  serviceAccountId: string | null;
  levels: AgentSeedLevels;
  rows: Array<{ path: string; level: 'read' | 'write' | 'manage' }>;
}

/**
 * The seed levels of one agent, read now: IAM's answer for it as its
 * service account (`agentPrincipalMay`) and the automerge term.
 */
export async function agentSeedLevelsOf(
  project: Pick<ProjectRow, 'accountId' | 'projectId' | 'metadata'>,
  grant: AgentGrant,
  serviceAccountId: string | null,
): Promise<AgentSeedLevels> {
  const may = await agentPrincipalMay({ accountId: project.accountId, projectId: project.projectId, serviceAccountId, grant });
  const automerge = resolveFeatureFlag(project.metadata, 'change_request_automerge') && may(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  return agentSeedLevels(may, automerge);
}

/**
 * Seed `project` (module doc). `apply: false` is a dry run: the counts only,
 * nothing written, no service account made (an agent without one is read
 * with the default ceiling, which is what binds it until a role is bound).
 */
export async function seedPathAccess(
  project: ProjectRow,
  opts: {
    apply?: boolean;
    now?: Date;
    /** The general access the first seed writes: today's roles (the default), or none, for a new workspace (AD55). */
    general?: 'roles' | 'none';
  } = {},
): Promise<PathAccessSeedResult> {
  const apply = opts.apply !== false;
  const version = await servedConfigVolumeHead(project);
  if (!version) {
    // The switch's answer, as the split's (`agentSplitHttpAnswer`): the split refuses first in the switch.
    throw new AgentSplitRefusedError(
      'path_access_seed_no_volume_head',
      409,
      'The config volume of this workspace holds no version yet, so there is no agent to give access to. Import the config first, then turn path_access on.',
    );
  }
  // The manifest at that version, imports merged: a manifest that does not read throws, and the flag stays off.
  const found = await (await configReaderAt(project, version, { gitAuth: 'none' })).readManifestFile({ strictRef: true });
  const root = found?.path ?? 'kortix.yaml';
  // The rest of the config, entry by entry (AD81): `/Config` holds only the lowest level of the three areas.
  const cv = await findConfigVolume(project.projectId);
  const restTrees = configRestTrees(root, cv ? await listConfigTopEntries(cv, version) : []);
  const seeds: AgentSeed[] = [];
  const declared = grantsOfManifestText(found?.content ?? null);
  for (const [agent, grant] of declared) {
    if (isMyKortixAgentName(agent)) continue;
    const ids = { accountId: project.accountId, projectId: project.projectId, agentName: agent };
    const serviceAccountId = apply ? await ensureAgentServiceAccount(ids) : await activeAgentServiceAccountId(ids);
    const levels = await agentSeedLevelsOf(project, grant, serviceAccountId);
    seeds.push({ agent, serviceAccountId, levels, rows: agentSeedGrants(levels, treePath(agentFilePath(root, agent), root), restTrees) });
  }
  // The first seed's time stays: a later seed moves only the version (the `/Project` prune keeps what was shared after it).
  const first = pathAccessSeedOf(project.metadata);
  const at = first?.at ?? (opts.now ?? new Date()).toISOString();
  // General access: derived once, by the first seed that finds no `general` in the marker (AD38).
  const general = pathAccessGeneralOf(project.metadata) ? null : opts.general === 'none' ? [] : await deriveGeneralRows(project.accountId, restTrees);
  // A workspace that starts closed stays marked so by every later seed (AD55).
  const closed = opts.general === 'none' || pathAccessStartedClosed(project.metadata);
  const run = async (): Promise<PathAccessSeedResult> => {
    // Checked before any write: a prune that cannot check refuses the switch, and nothing is written.
    const stale = await staleConfigGrants(project, { version, root, agents: new Set(declared.keys()) });
    const counts = await writeSeedRows(project, seeds, apply);
    const generalCounts = general ? await writeGeneralRows(project, general, apply) : { inserted: 0, updated: 0, deleted: 0, kept: 0, written: false };
    if (apply) {
      await removeGrants(project, stale);
      await updateProjectRows(eq(projectsView.projectId, project.projectId), {
        metadata: metadataMerge(
          { [PATH_ACCESS_SEED_KEY]: { version, at, general: true, ...(closed ? { closed } : {}), ...(pathAccessListOf(project.metadata) ? { list: true } : {}) } },
          [PATH_ACCESS_RECONCILE_KEY],
        ),
      });
    }
    const generalDiffs = apply ? undefined : await generalAccessDiffs(project, root, general ?? (await listGeneralAccess(project.projectId)));
    return {
      version,
      agents: seeds.length,
      ...counts,
      pruned: stale.length,
      seededAt: at,
      reseed: first !== null,
      applied: apply,
      general: generalCounts,
      ...(generalDiffs ? { generalDiffs } : {}),
    };
  };
  const seeded = apply ? await withConfigGrantLock(project.projectId, run) : await run();
  // AD82: the default "Can list" rows, once per workspace (after the marker carries `general`: the config row needs it).
  const result = pathAccessListOf(project.metadata) ? seeded : { ...seeded, list: await seedListAccess(project, { apply, generalOn: true }) };
  logger.info(
    `[path-access-seed] project ${project.projectId}${apply ? '' : ' (dry run)'}: ${result.agents} agent(s) at ${version}; ${result.inserted} grant(s) added, ${result.updated} changed, ${result.deleted} removed, ${result.kept} kept as a person set them, ${result.pruned} stale grant(s) pruned; general access ${result.general.written ? `${result.general.inserted} row(s) added, ${result.general.updated} changed, ${result.general.deleted} removed, ${result.general.kept} kept` : 'stored before, left as it is'}`,
  );
  return result;
}

/**
 * Start Drive-style access on a workspace that was just created with
 * `path_access` on and holds its first config version (decision AD55): each
 * agent moves into its own file, the seed runs with no general access, and
 * `creatorId` gets manage on `/Config`, the whole repository, as the owner of a new Drive
 * folder does: an owner or an admin manages it already, the holder of a
 * custom role that creates workspaces would not. Then it stores the
 * workspace's own `path_access` choice, so a later change of the platform
 * default does not open a closed workspace to every member. Throws what the
 * split and the seed throw: the caller removes the workspace.
 */
export async function startPathAccess(project: ProjectRow, creatorId: string): Promise<void> {
  await splitAgentsForPathAccess(project);
  await seedPathAccess(project, { general: 'none' });
  // AD86: the starter's agents keep the reach a new workspace's agents had: their explicit agent-default row (with
  // the flag on, an agent with no role is a member). An agent added after this starts as member.
  await bindAgentDefaultRolesFor(project.projectId);
  // Manage on `/Config`, the whole repository (AD81): it covers the agent and skills folders below it.
  await withConfigGrantLock(project.projectId, async () => {
    await setConfigGrant({
      accountId: project.accountId,
      projectId: project.projectId,
      path: CONFIG_TREE_ROOT,
      principal: { type: 'user', id: creatorId },
      level: 'manage',
      source: 'system',
      grantedBy: creatorId,
    });
  });
  await updateProjectRows(eq(projectsView.projectId, project.projectId), { metadata: metadataMergeSubtree('experimental', { path_access: true }) });
}

/**
 * The "Can list" step (decision AD82), once per workspace: everyone in the
 * workspace sees the names in `/Config` and in each ordinary top-level
 * Files folder, and opens nothing there until someone shares it.
 *
 * - `/Config`: one workspace row at "Can list" (`seed`), unless the
 *   workspace holds a row there already, at any level: a higher general
 *   level stays, and a person's choice stays.
 * - Files: one workspace row at "Can list" (`seed`) on each top-level
 *   folder that takes general access (drives/folders.ts
 *   `generalListFolder`: never a person's own folder, `/Project`, a
 *   Space's, an agent's or a Bot's), unless it holds one.
 * - Then the seed marker carries `list: true`, and no later seed runs the
 *   step again: a manager's "No access" (the row removed) stays. A new
 *   top-level folder gets its row when it is made (`POST …/files/mkdir`).
 *
 * Idempotent: a second run adds nothing. `apply: false` is a dry run: the
 * counts only. The volume listing runs outside the config grant lock.
 */
export async function seedListAccess(project: ProjectRow, opts: { apply?: boolean; generalOn?: boolean } = {}): Promise<ListAccessSeedResult> {
  const apply = opts.apply !== false;
  const { findProjectDrive, listFolderListRows, readDriveVolume, setFolderListRow } = await import('../drives/service');
  const { listVolumeFiles } = await import('../drives/volumes');
  const drive = await findProjectDrive(project.projectId);
  const entries = drive ? await readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false), () => []) : [];
  // `/Project`, or `/Memory` with one tree, takes a row a manager sets (AD98), never a seeded one: who reads it stays what their project rights give.
  const ownFolder = workspaceFolderOf({ oneTree: resolveFeatureFlag(project.metadata, 'config_one_tree') }).dir;
  const tops = entries.filter((e) => e.type === 'dir' && generalListFolder(e.path) && e.path !== PROJECT_FOLDER_DIR && e.path !== ownFolder).map((e) => e.path);
  const held = new Set((drive ? await listFolderListRows(drive) : []).map((r) => r.path));
  const filesAdd = tops.filter((path) => !held.has(path));
  const result: ListAccessSeedResult = { config: 'off', filesAdded: filesAdd.length, filesKept: tops.length - filesAdd.length, applied: apply };
  const generalOn = opts.generalOn ?? generalAccessOn(project.metadata);
  const write = async () => {
    if (generalOn) {
      const rows = await listConfigRows(project.projectId);
      const workspaceAtRoot = [...rows.general, ...rows.listed].some((r) => r.audience === 'workspace' && r.path === CONFIG_TREE_ROOT);
      result.config = workspaceAtRoot ? 'kept' : 'added';
      if (apply && !workspaceAtRoot) {
        await setConfigGrant({
          accountId: project.accountId,
          projectId: project.projectId,
          path: CONFIG_TREE_ROOT,
          principal: { type: 'project', id: project.projectId },
          level: 'list',
          source: 'seed',
          grantedBy: null,
        });
      }
    }
    if (!apply || !drive) return;
    for (const path of filesAdd) await setFolderListRow(drive, path, { grantedBy: null, source: 'seed' });
  };
  if (apply) await withConfigGrantLock(project.projectId, write);
  else await write();
  if (apply) await updateProjectRows(eq(projectsView.projectId, project.projectId), { metadata: metadataMergeSubtree(PATH_ACCESS_SEED_KEY, { list: true }) });
  logger.info(
    `[path-access-seed] project ${project.projectId}${apply ? '' : ' (dry run)'}: "Can list" /Config ${result.config}; ${result.filesAdded} top-level folder(s) ${apply ? 'given' : 'would get'} "Can list", ${result.filesKept} had it`,
  );
  return result;
}

/**
 * The general access rows today's roles give (iam/path-access.ts
 * `generalSeedRows`): the built-in project member role for the workspace
 * row; the project manager role and every custom role of the account for
 * the role rows. Reads the system roles (memoized), the account's custom
 * roles and each one's actions.
 */
async function deriveGeneralRows(accountId: string, restTrees: readonly string[]): Promise<GeneralSeedRow[]> {
  const [system, custom] = await Promise.all([loadSystemRoles(), accountCustomRoles(accountId)]);
  const member = system.byKey.get('project:member')?.actions ?? new Set<string>();
  const audiences = [...CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS].flatMap((key) => {
    const role = system.byKey.get(`project:${key}`);
    return role ? [{ roleId: role.roleId, actions: role.actions }] : [];
  });
  const customs = await Promise.all(custom.map(async (r) => ({ roleId: r.roleId, actions: new Set((await roleActionRows(r.roleId)).map((a) => a.action)) })));
  return generalSeedRows(member, [...audiences, ...customs], restTrees);
}

/** The key of a general access row: its audience and its path. */
const generalKey = (r: Pick<GeneralSeedRow, 'audience' | 'roleId' | 'path'>) => `${r.audience}|${r.roleId ?? ''}|${r.path}`;

/**
 * Upsert the derived general access rows (`source = 'seed'`), delete the
 * seed rows no longer derived, and never touch an (audience, path) that
 * holds a row of another source: a person set it (`manual`).
 */
async function writeGeneralRows(project: ProjectRow, rows: readonly GeneralSeedRow[], apply: boolean): Promise<PathAccessSeedResult['general']> {
  const counts = { inserted: 0, updated: 0, deleted: 0, kept: 0, written: true };
  const existing = await listGeneralAccess(project.projectId);
  const at = new Map<string, GeneralAccessRow[]>();
  for (const r of existing) at.set(generalKey(r), [...(at.get(generalKey(r)) ?? []), r]);
  const derived = new Set(rows.map(generalKey));
  for (const row of rows) {
    const here = at.get(generalKey(row)) ?? [];
    if (here.some((r) => r.source !== 'seed')) {
      counts.kept++;
      continue;
    }
    if (here.length === 1 && here[0]!.level === row.level) continue;
    if (here.length > 0) counts.updated++;
    else counts.inserted++;
    if (!apply) continue;
    await setConfigGrant({
      accountId: project.accountId,
      projectId: project.projectId,
      path: row.path,
      principal: row.audience === 'workspace' ? { type: 'project', id: project.projectId } : { type: 'role', id: row.roleId! },
      level: row.level,
      source: 'seed',
      grantedBy: null,
    });
  }
  for (const r of existing) {
    if (r.source !== 'seed' || derived.has(generalKey(r))) continue;
    counts.deleted++;
    if (apply) await removeConfigGrant(project.accountId, r.grantId);
  }
  return counts;
}

/**
 * The dry run's report (A2.12): each person who reaches the workspace whose
 * stored general access (`rows`, the derived or the stored ones) differs
 * from their live rule at a top folder (iam/path-access.ts `liveTopLevels`,
 * IAM asked as the person with a browser login). By design (AD43) two
 * differences show: a role with a write action and no `project.file.read`
 * (write now, nothing before), and an owner or admin at `/Config/skills` and
 * `/Config` (manage now, write before). Reads IAM's answers per person.
 */
async function generalAccessDiffs(
  project: Pick<ProjectRow, 'accountId' | 'projectId'>,
  root: string,
  rows: readonly Pick<GeneralSeedRow, 'audience' | 'roleId' | 'path' | 'level'>[],
): Promise<GeneralAccessDiff[]> {
  const members = (await accountMemberJoinRows(project.accountId)).map((r) => r.userId);
  const people = await workspaceMembersAmong(project.accountId, project.projectId, members);
  const out: GeneralAccessDiff[] = [];
  const obj = { type: 'project' as const, id: project.projectId };
  for (const { user_id: userId } of people) {
    const actor = actorForUser(userId, project.accountId);
    const verdicts = await Promise.all(LIVE_RULE_ACTIONS.map((action) => authorize(actor, action, obj)));
    const held = new Set(LIVE_RULE_ACTIONS.filter((_, i) => verdicts[i]!.allowed));
    const live = liveTopLevels((action) => held.has(action), root);
    const general = generalAccessFor(await configAudienceOf(actor, project.projectId), rows);
    for (const top of CONFIG_TREE_FOLDERS) {
      // The rest of `/Config` keeps its level on the root manifest and the fixed folders (AD81).
      const stored = personRule(configAreaProbe(top, root), general);
      if (stored !== live[top]) out.push({ userId, path: top, live: live[top]!, stored });
    }
  }
  return out;
}

/** Upsert the derived seed rows, delete the stale ones, skip a (principal, path) that holds another source's row. */
async function writeSeedRows(project: ProjectRow, seeds: AgentSeed[], apply: boolean): Promise<Pick<PathAccessSeedResult, 'inserted' | 'updated' | 'deleted' | 'kept'>> {
  const counts = { inserted: 0, updated: 0, deleted: 0, kept: 0 };
  const existing = await listConfigGrants(project.projectId);
  const key = (principalId: string, path: string) => `${principalId}|${path}`;
  const at = new Map<string, typeof existing>();
  for (const g of existing) {
    if (g.principalType !== 'agent') continue;
    const k = key(g.principalId, g.path);
    at.set(k, [...(at.get(k) ?? []), g]);
  }
  const derived = new Set<string>();
  for (const seed of seeds) {
    for (const row of seed.rows) {
      const here = seed.serviceAccountId ? (at.get(key(seed.serviceAccountId, row.path)) ?? []) : [];
      if (seed.serviceAccountId) derived.add(key(seed.serviceAccountId, row.path));
      if (here.some((g) => g.source !== 'seed')) {
        counts.kept++;
        continue;
      }
      const same = here.find((g) => g.level === row.level);
      if (same && here.length === 1) continue;
      if (here.length > 0) counts.updated++;
      else counts.inserted++;
      if (!apply || !seed.serviceAccountId) continue;
      await setConfigGrant({
        accountId: project.accountId,
        projectId: project.projectId,
        path: row.path,
        principal: { type: 'agent', id: seed.serviceAccountId },
        level: row.level,
        source: 'seed',
        grantedBy: null,
      });
    }
  }
  for (const g of existing) {
    if (g.source !== 'seed' || g.principalType !== 'agent' || derived.has(key(g.principalId, g.path))) continue;
    counts.deleted++;
    if (apply && g.grantId) await removeConfigGrant(project.accountId, g.grantId);
  }
  return counts;
}

/** The prune could not check what the config holds: the switch, or the save that reconciles, writes nothing. */
export class ConfigGrantPruneUnavailableError extends AgentSplitRefusedError {
  constructor(cause: unknown) {
    super(
      'path_access_prune_unavailable',
      503,
      'Kortix could not read the config volume of this workspace to check which access grants still hold, so nothing changed. Try again in a minute.',
    );
    this.cause = cause;
  }
}

/** The ground a prune decides on: the config at `version` (its root, the agents it declares). */
export interface ConfigPruneGround {
  version: string;
  root: string;
  agents: ReadonlySet<string>;
}

/**
 * The config grants of `project`, of any source, that no longer hold
 * anything (trap T16), so `path_access` on starts from what the config holds
 * at `at.version`. Reads only. A grant is stale when:
 * - its tree path is one the config does not hold (not a top folder, and no
 *   file or folder at its config path): a path removed while the flag was
 *   off, or a remove whose cleanup failed;
 * - it is to a service account with no row, or to an agent's service account
 *   whose agent the manifest does not declare (or that is another
 *   workspace's): a name removed while the flag was off keeps no grant for
 *   the day it is used again. My Kortix is never declared and keeps its
 *   grants; so does a bot (a service account of no agent);
 * - it is to a person who no longer reaches the workspace
 *   (iam/membership-read.ts `workspaceMembersAmong`: an account owner or
 *   admin, any account member of the account's one workspace, a project
 *   role, a project group grant), or to a team the account no longer has.
 * A stored general access row (A2.12, AD40) is stale on the same path test
 * as a grant (an area folder's and a rest tree's never are, AD81), and when its role is gone
 * ({@link staleGeneralRows}).
 * Throws {@link ConfigGrantPruneUnavailableError} when it cannot check a path
 * (no config volume, or a stat that fails): it never keeps a grant it could
 * not check.
 */
export async function staleConfigGrants(project: Pick<ProjectRow, 'accountId' | 'projectId'>, at: ConfigPruneGround): Promise<Array<Pick<FolderGrant, 'grantId' | 'path'>>> {
  const rows = await listConfigRows(project.projectId);
  const grants = rows.grants;
  // A "Can list" row (AD82) is a general access row too: stale on the same tests.
  const general = [...rows.general, ...rows.listed];
  const goneRoles = general.length > 0 ? await staleGeneralRows(project, general) : [];
  // The area folders and the rest's trees hold the seed's per-area levels (AD81): never stale, as a top folder never was.
  const tops = new Set<string>([...Object.values(CONFIG_TREE), ...configRestTrees(at.root)]);
  const generalBelow = general.filter((r) => !tops.has(r.path));
  if (grants.length === 0 && generalBelow.length === 0) return goneRoles;
  const held = new Map<string, boolean>();
  const paths = [...new Set([...grants, ...generalBelow].map((g) => g.path))].filter((path) => !tops.has(path));
  const cv = paths.length > 0 ? await findConfigVolume(project.projectId) : null;
  if (paths.length > 0 && !cv) throw new ConfigGrantPruneUnavailableError(new Error('no config volume'));
  // A grant stands on a level tree path: it names a file while any config path of it holds one (`levelTreeSources`:
  // beside a root in a folder, `/Config/skills/<s>` is `config/skills/<s>` and the repository root's `skills/<s>`).
  for (const path of paths) {
    try {
      let found = false;
      for (const source of levelTreeSources(path, at.root)) {
        if ((await statConfigPath(cv!, source, at.version)) !== null) {
          found = true;
          break;
        }
      }
      held.set(path, found);
    } catch (err) {
      throw new ConfigGrantPruneUnavailableError(err);
    }
  }
  const pathGone = (path: string) => !tops.has(path) && !held.get(path);
  // A general row goes on the grants' path test, or with its role; once.
  const staleGeneral = [...new Map([...goneRoles, ...generalBelow.filter((r) => pathGone(r.path))].map((r) => [r.grantId, r])).values()];
  if (grants.length === 0) return staleGeneral;
  const ids = (type: FolderGrant['principalType']) => [...new Set(grants.filter((g) => g.principalType === type).map((g) => g.principalId))];
  const [accounts, people, teams] = await Promise.all([
    serviceAccountsAmong(project.accountId, ids('agent')),
    workspaceMembersAmong(project.accountId, project.projectId, ids('user')),
    ids('group').length > 0 ? groupRows({ accountId: project.accountId, groupIds: ids('group') }) : Promise.resolve([]),
  ]);
  const members = new Set([...people].map((r) => r.user_id));
  const groups = new Set(teams.map((t) => t.groupId));
  const gonePrincipal = (g: FolderGrant) => {
    if (g.principalType === 'user') return !members.has(g.principalId);
    if (g.principalType === 'group') return !groups.has(g.principalId);
    const account = accounts.get(g.principalId);
    if (!account) return true;
    if (account.agentName === null) return false;
    return account.projectId !== project.projectId || (!at.agents.has(account.agentName) && !isMyKortixAgentName(account.agentName));
  };
  return [...grants.filter((g) => !!g.grantId && (pathGone(g.path) || gonePrincipal(g))), ...staleGeneral];
}

/**
 * The general access rows of `project` that reach no one any more (A2.12):
 * a `role` row whose role is no longer one a general row may name
 * (iam/assignments.ts `isConfigRoleAudience`: the project Manager role, or
 * a custom role of the account): the role was deleted. The path test
 * is {@link staleConfigGrants}'s, the same as a grant's: a row on a path the
 * config no longer holds goes, so a file made again at that path starts
 * with no row (T16); a top folder's row never goes on its path. The grant
 * upkeep of a save removes such a row at once (config-source/
 * config-grant-upkeep.ts); this prune catches the rest (a removal while the
 * flag was off, a cleanup that failed).
 */
async function staleGeneralRows<R extends GeneralAccessRow | GeneralListRow>(project: Pick<ProjectRow, 'accountId'>, general: readonly R[]): Promise<R[]> {
  const roles = general.filter((r) => r.audience === 'role');
  if (roles.length === 0) return [];
  const [system, custom] = await Promise.all([loadSystemRoles(), accountCustomRoles(project.accountId)]);
  const live = new Set<string>(
    [...custom, ...[...system.byId.values()].map((r) => ({ ...r, accountId: null }))].filter((r) => isConfigRoleAudience(r, project.accountId)).map((r) => r.roleId),
  );
  return roles.filter((r) => !live.has(r.roleId!));
}

/**
 * Delete the stale config grants of `project` ({@link staleConfigGrants}),
 * one audited revoke each; `apply: false` counts them only. Returns the
 * number deleted, or (dry run) that would be.
 */
export async function pruneStaleConfigGrants(project: Pick<ProjectRow, 'accountId' | 'projectId'>, at: ConfigPruneGround, apply: boolean): Promise<number> {
  const stale = await staleConfigGrants(project, at);
  if (apply) await removeGrants(project, stale);
  return stale.length;
}

/**
 * Mark `projectId`: the config grant upkeep after a save failed
 * ({@link PATH_ACCESS_RECONCILE_KEY}), so a grant it should have moved or
 * deleted may still stand. The next save reconciles
 * ({@link reconcileConfigGrants}).
 */
export async function markConfigGrantsToReconcile(projectId: string): Promise<void> {
  await updateProjectRows(eq(projectsView.projectId, projectId), { metadata: metadataMerge({ [PATH_ACCESS_RECONCILE_KEY]: true }) });
}

/**
 * The save after a failed upkeep: delete every stale config grant at `at`
 * ({@link pruneStaleConfigGrants}) under the grant lock, then clear the
 * mark. Throws as the prune throws, and the mark stays. Returns the number
 * deleted.
 */
export async function reconcileConfigGrants(project: Pick<ProjectRow, 'accountId' | 'projectId'>, at: ConfigPruneGround): Promise<number> {
  const pruned = await withConfigGrantLock(project.projectId, () => pruneStaleConfigGrants(project, at, true));
  await updateProjectRows(eq(projectsView.projectId, project.projectId), { metadata: metadataMerge({}, [PATH_ACCESS_RECONCILE_KEY]) });
  logger.info(`[path-access-reconcile] project ${project.projectId}: ${pruned} stale config grant(s) deleted at ${at.version}`);
  return pruned;
}

/** Revoke `grants` that are still live (another write may have taken one already). */
async function removeGrants(project: Pick<ProjectRow, 'accountId' | 'projectId'>, grants: readonly Pick<FolderGrant, 'grantId'>[]): Promise<void> {
  if (grants.length === 0) return;
  const { grants: held, general, listed } = await listConfigRows(project.projectId);
  const live = new Set<string | undefined>([...held.map((g) => g.grantId), ...general.map((r) => r.grantId), ...listed.map((r) => r.grantId)]);
  for (const g of grants) if (live.has(g.grantId)) await removeConfigGrant(project.accountId, g.grantId!);
}

/**
 * The manifest validator's warnings on a seeded workspace (`path_access` on
 * and `path_access_seed` set): an agent whose `kortix_permissions` in `raw`
 * adds `project.agent.write`, `project.skill.write`, `project.file.write` or
 * `project.config.automerge` over what the served config declares for it
 * (every one of them for a new agent, all of them for `all`). Those actions
 * no longer open an agent's config paths there: its config grants do (T10).
 * Empty on any other workspace, with no read.
 */
export async function seededPermissionWarnings(project: ProjectRow, raw: string): Promise<Array<{ path: string; message: string; severity: 'warning' }>> {
  if (!resolveFeatureFlag(project.metadata, 'path_access') || pathAccessSeedOf(project.metadata) === null) return [];
  const proposed = grantsOfManifestText(raw);
  if (proposed.size === 0) return [];
  const served = grantsByAgent(await loadProjectAgents(project));
  const warnings: Array<{ path: string; message: string; severity: 'warning' }> = [];
  for (const [agent, grant] of proposed) {
    if (isMyKortixAgentName(agent)) continue;
    const was = served.get(agent);
    const before = new Set(was ? pathDecidingActions(was.permissions, toLegacyAction) : []);
    for (const action of pathDecidingActions(grant.permissions, toLegacyAction)) {
      if (!before.has(action)) warnings.push({ path: `agents.${agent}.kortix_permissions`, message: `${action}: ${CONFIG_PATH_ACTION_WARNING}.`, severity: 'warning' });
    }
  }
  return warnings;
}
