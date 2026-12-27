/**
 * The one write path for a project's feature-flag override. Two routes call
 * it: `PATCH /v1/projects/:id/features` (holders of `project.settings.write`:
 * project admins) and
 * `PUT /v1/admin/api/projects/:id/features` (platform operators).
 */
import type { FeatureFlagKey } from '@kortix/api-contract';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import {
  loadConfigOff,
  loadConfigSwitch,
  loadProjectRow,
  metadataClearSubtreeKey,
  metadataMergeSubtree,
  refuseMovedConfigHead,
  refuseOneTreeOff,
  seedPathAccess,
  settleMovedAgentAccess,
  splitAgentsForPathAccess,
  stampHeldRevisions,
  switchToOneTree,
  type ConfigOffReport,
  type ConfigSwitchOptions,
  type ConfigSwitchReport,
  type OneTreeOptions,
  type OneTreeReport,
} from '../projects/surface';
import { refuseReservedDriveNames } from '../drives/reserved-names';
import { bindAgentDefaultRolesFor } from '../iam/agent-default-role';
import { isOperatorOnlyFeatureFlag, pathAccessFoldsIn, RENAMED_FROM, requiredFeatureFlag, resolveFeatureFlag } from './registry';
import { runFeatureFlagToggleEffects, trackToggleEffect } from './toggle-effects';
import { deleteInertProjectFolderGrants, deleteOldPeopleGrants } from '../drives/service';
import { projectFolderMade } from '../drives/project-folder';
import { logger } from '../lib/logger';
import { projectsView, updateProjectRowsReturning } from '../workspaces/rows';

/**
 * Sets (`true`/`false`) or clears (`null`) one override. Returns the updated
 * project row, or null when the project does not exist.
 *
 * `experimental` is a NESTED object, so the merge runs in SQL on the CURRENT
 * sub-object: two flags toggled concurrently both land. Clearing the last
 * override drops the `experimental` key. The key name `experimental` is a
 * stable storage detail. Every write preserves the routing pin.
 *
 * `config_volume` to on copies the whole repository first: the config to the
 * config volume, every other file to `/Project` ({@link bringRepository}).
 * What refuses throws its error (projects/config-switch/errors.ts
 * `switchRefusalOf` reads each), and the flag stays off. Written again while
 * on, it copies what is missing. `actorUserId` names the operator in the
 * audit event. To off, git gets every change made meanwhile first
 * ({@link leaveBeforeConfigVolumeOff}).
 *
 * A flag that builds on another (registry `requires`: `path_access` on
 * `config_volume`) is refused on while that flag resolves off
 * ({@link FeatureFlagRequiresError}), and nothing is written.
 *
 * A write after which `path_access` resolves on, while it resolved off
 * before, first refuses while the Drive holds a top-level folder named as a
 * config tree folder (drives/reserved-names.ts `FilesReservedNameError`,
 * mapped by `filesReservedNameHttpAnswer`), then moves every agent into its
 * own file ({@link splitBeforePathAccessOn}); a split that refuses throws
 * (projects/agent-split.ts `agentSplitHttpAnswer` maps it). Either refusal:
 * nothing is written. Then it deletes the workspace's Drive shares with a
 * person or a team made before 2026-11-03 (Drive-style Access Plan A2.8),
 * which must never count once the flag is on; a delete that fails throws,
 * and the flag stays off.
 *
 * The fold (A8.5): a write after which `config_volume` resolves on also
 * stores `path_access` on ({@link pathAccessFoldsIn}: not when an operator
 * stored it off, nor under the kill switch), with the switch above, in the
 * same row write. A switch that refuses keeps `config_volume` off too.
 *
 * `config_one_tree` to on moves every file of `/Project` first
 * (projects/one-tree/move.ts `switchToOneTree`), and the flag is written in
 * the transaction that lands them; a refusal (`oneTreeHttpAnswer`) leaves
 * the workspace as it was. It does not go off again: a write after which it
 * resolves off, one of the flags it needs included, is refused.
 */
export async function writeProjectFeatureFlag(
  projectId: string,
  feature: FeatureFlagKey,
  enabled: boolean | null,
  opts: {
    actorUserId?: string | null;
    /** The caller checked that a platform operator asks: an operator-only flag is refused without it. */
    operatorChecked?: boolean;
    /** The move to one tree: its limits, what it may leave behind, and who gets its report. */
    oneTree?: OneTreeOptions & { onReport?: (report: OneTreeReport) => void };
    /** `config_volume` to on: its limits, whether files Files cannot hold may stay in git alone, and who gets the report. */
    configOn?: Partial<ConfigSwitchOptions> & { onReport?: (report: ConfigSwitchReport) => void };
    /** `config_volume` to off: whether it goes off although git does not take every change. */
    configOff?: { leaveBehind?: boolean; onReport?: (report: ConfigOffReport) => void };
  } = {},
) {
  const actorUserId = opts.actorUserId ?? null;
  if (isOperatorOnlyFeatureFlag(feature, enabled) && !opts.operatorChecked) throw new FeatureFlagOperatorOnlyError(feature);
  await refuseWithoutRequiredFlag(projectId, feature, enabled);
  await refuseOneTreeOffBy(projectId, feature, enabled);
  const left = feature === 'config_volume' ? await leaveBeforeConfigVolumeOff(projectId, enabled, opts.configOff) : null;
  const folds = feature === 'config_volume' && (await pathAccessFoldsWith(projectId, enabled));
  const writes: FlagWrites = folds ? { [feature]: enabled, path_access: true } : { [feature]: enabled };
  // `path_access` too: with it on, a session gets no repository, so `/Project` has to hold the files (view mode, M1).
  const { brought, split } = feature === 'config_volume' || (feature === 'path_access' && enabled) ? await bringRepository(projectId, writes, { ...opts.configOn, actorUserId }) : { brought: null, split: await splitBeforePathAccessOn(projectId, writes) };
  // A flag's earlier keys go with every write, so a reset returns it to its default (registry.ts RENAMED_FROM).
  // A mirrored earlier key is written with the flag's value instead, and cleared only by a reset.
  const mirrored = enabled === null ? [] : (MIRRORED_EARLIER[feature] ?? []);
  const earlier = (RENAMED_FROM[feature] ?? []).filter((key) => !mirrored.includes(key));
  const mirror = Object.fromEntries(mirrored.map((key) => [key, enabled]));
  const metadataExpr =
    enabled === null
      ? folds
        ? metadataMergeSubtree('experimental', { path_access: true }, [feature, ...earlier])
        : metadataClearSubtreeKey('experimental', [feature, ...earlier])
      : metadataMergeSubtree('experimental', { ...mirror, ...writes }, earlier);
  // The value before the write and the write itself in one transaction (row lock), so a
  // toggle effect tells "turned on again" from a repeated "on" even under concurrent PATCHes.
  // `updated_at` is the DB clock truncated to ms: the effect compares `#general`'s
  // `created_at` with it, so both sides use one clock.
  const writeRow = (lock: 'update' | 'no key update') => db.transaction(async (tx) => {
    const [before] = await tx
      .select({ metadata: projectsView.metadata })
      .from(projectsView)
      .where(eq(projectsView.projectId, projectId))
      .for(lock);
    if (!before) return null;
    // A switch to one tree can store its flag between the first check and this lock.
    if (takesOneTree(feature, enabled)) refuseOneTreeOff(before.metadata, metadataAfterWrite(before.metadata, writes));
    // The access rows the split moved into the agents' files are still the rows (M5): else 409, and nothing is written.
    // And the head is still the version the switch checked (A4.9): a save in between ran with the flag off.
    if (split) {
      await settleMovedAgentAccess(projectId, split.access, tx);
      await refuseMovedConfigHead(projectId, split.versionId, tx);
    }
    // To off: a config version saved since git got them all is not in git.
    if (left?.version) await (await loadConfigOff()).refuseMovedHead(projectId, left.version, tx);
    const [updated] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), { metadata: metadataExpr, updatedAt: sql`date_trunc('milliseconds', now())` }, tx);
    return updated ? { row: updated, previousMetadata: before.metadata } : null;
  });
  const move = (await turnsOneTreeOn(projectId, writes)) ? await switchToOneTree(projectId, () => writeRow('no key update'), opts.oneTree) : null;
  const written = move ? move.written : await writeRow('update');
  if (!written) return null;
  const { row, previousMetadata } = written;
  // A commit that landed between the switch's last look at git and this write comes in now.
  if (brought) {
    await (await loadConfigSwitch()).settleConfigSwitch(projectId, brought);
    opts.configOn?.onReport?.(brought.report);
  }
  // Convergence work (connector materialization, sandbox env fan-out) runs
  // behind the response; runFeatureFlagToggleEffects retries once and logs
  // failures at error level. See ./toggle-effects.ts.
  // `chat` is withdrawn into `channels` (registry.ts): its effects (#general, filing sessions) run on that switch too.
  // The fold: `path_access`, written with `config_volume`, runs its effects too.
  const effects: Promise<void>[] = [];
  for (const key of feature === 'channels' ? [feature, 'chat' as const] : folds ? [feature, 'path_access' as const] : [feature]) {
    effects.push(runFeatureFlagToggleEffects({
      key,
      projectId,
      accountId: row.accountId,
      metadata: row.metadata,
      previousMetadata,
      writtenAt: row.updatedAt,
    }));
  }
  // Until the effects ran, a box still pushed to git, or wrote to `/Project`.
  if (brought) trackToggleEffect(Promise.allSettled(effects).then(async () => (await loadConfigSwitch()).settleConfigSwitch(projectId, brought)));
  if (left) trackToggleEffect(Promise.allSettled(effects).then(async () => (await loadConfigOff()).settleConfigOff(left.project)));
  if (move) {
    opts.oneTree?.onReport?.(move.report);
    await move.settle();
    // Until the effects ran, a session's box still mounted `/Project`.
    trackToggleEffect(Promise.allSettled(effects).then(move.finish));
  }
  return row;
}

/** Whether `writes` make `config_one_tree` resolve on, while it resolved off. Only that flag's own write can: the two it needs are on before it. */
async function turnsOneTreeOn(projectId: string, writes: FlagWrites): Promise<boolean> {
  if (!('config_one_tree' in writes)) return false;
  const row = await loadProjectRow(projectId);
  return !!row && !resolveFeatureFlag(row.metadata, 'config_one_tree') && resolveFeatureFlag(metadataAfterWrite(row.metadata, writes), 'config_one_tree');
}

/** Whether the write can turn one tree off: of the flag itself, or of one it needs. */
const takesOneTree = (feature: FeatureFlagKey, enabled: boolean | null) => enabled !== true && (feature === 'config_one_tree' || feature === 'path_access' || feature === 'config_volume');

/** Refuse a write that takes one tree away: of the flag itself, or of one it needs. */
async function refuseOneTreeOffBy(projectId: string, feature: FeatureFlagKey, enabled: boolean | null): Promise<void> {
  if (!takesOneTree(feature, enabled)) return;
  const row = await loadProjectRow(projectId);
  if (row) refuseOneTreeOff(row.metadata, metadataAfterWrite(row.metadata, { [feature]: enabled }));
}

/**
 * A switch of `config_volume` from on to off: git serves the workspace again,
 * so its default branch first gets every change made while on, of the config
 * and of `/Project` (projects/config-switch/off.ts). What git does not take
 * refuses the switch. The files go while the flag is still on. A clear
 * returns the flag to its default: off only when the default is off.
 */
async function leaveBeforeConfigVolumeOff(projectId: string, enabled: boolean | null, opts: { leaveBehind?: boolean; onReport?: (report: ConfigOffReport) => void } = {}) {
  const project = await loadProjectRow(projectId);
  if (!project || !resolveFeatureFlag(project.metadata, 'config_volume') || resolveFeatureFlag(metadataAfterWrite(project.metadata, { config_volume: enabled }), 'config_volume')) return null;
  const report = await (await loadConfigOff()).leaveConfigVolume(project, { leaveBehind: opts.leaveBehind ?? false });
  if (!report) return null;
  opts.onReport?.(report);
  return { project, version: report.version };
}

/**
 * A write that leaves `config_volume` on: the config volume and `/Project`
 * first get the repository's files, then the agents move into their own files
 * ({@link splitBeforePathAccessOn}), and all of it starts again when a commit
 * landed meanwhile (projects/config-switch/switch.ts). With the flag on
 * already, only what is missing is copied. "On" is the value the flag
 * resolves to after the write: a clear counts the platform default, and under
 * the kill switch `KORTIX_CONFIG_VOLUMES=off` a stored on stays off, so
 * nothing is copied that could go stale before the switch is lifted.
 */
async function bringRepository(projectId: string, writes: FlagWrites, opts: Partial<ConfigSwitchOptions> & { actorUserId: string | null }) {
  const project = await loadProjectRow(projectId);
  const after = project && metadataAfterWrite(project.metadata, writes);
  if (!after || !resolveFeatureFlag(after, 'config_volume')) return { brought: null, split: await splitBeforePathAccessOn(projectId, writes) };
  const { prepareConfigSwitch, watchesGit, gitMovedSince, gitKeepsMoving, CONFIG_SWITCH_ROUNDS } = await loadConfigSwitch();
  for (let round = 1; round <= CONFIG_SWITCH_ROUNDS; round++) {
    const brought = await prepareConfigSwitch(projectId, after, { limits: opts.limits ?? 'route', acceptLeftOut: opts.acceptLeftOut ?? false, actorUserId: opts.actorUserId });
    // While git serves, the rows of the agents' own sets carry the names its YAML knows.
    const split = await splitBeforePathAccessOn(projectId, writes, { rowsWithFlag: brought !== null && brought.config !== 'served', foldersCount: brought?.adopts });
    if (!watchesGit(brought) || !(await gitMovedSince(projectId, brought.sha))) return { brought, split };
  }
  throw gitKeepsMoving();
}

/**
 * A write after which `path_access` resolves on, while it resolved off
 * before: every agent moves into its own file `agents/<name>.yaml` first, in
 * one config volume version (projects/agent-split.ts). It runs after the
 * import of a `config_volume` switch, so a write that turns `config_volume`
 * on under a stored `path_access` on splits the tree it just imported. The
 * split reads the project as it will be after the write (its `metadata`):
 * the volume serves it then. It throws its refusal, and nothing is written.
 * Before the split: a Drive that holds a top-level `Config` (any case)
 * refuses the switch (decision AD30, drives/reserved-names.ts), and nothing
 * is split or written. The Drive's `/Agents` (each agent's own folder) is
 * no config folder (decision AD81). A root manifest in a folder refuses the
 * split (409 `path_access_root_in_folder`, projects/agent-split.ts).
 * Then each agent's live config rule is written as config grants and the
 * project is marked seeded (projects/path-access-seed.ts, A2.3): a seed that
 * fails throws too, and the flag stays off. Each agent that holds no role
 * then gets the explicit `agent-default` row (iam/agent-default-role.ts
 * `bindAgentDefaultRolesFor`): with the flag on, an agent with no role is a
 * member, so without it the switch would narrow every such agent. Every off→on seeds again. Last,
 * the workspace's Drive shares with a person or a team made before
 * 2026-11-03 go (drives/service.ts `deleteOldPeopleGrants`, decision AD16):
 * with the flag on, a share with a person counts, and those must not. They
 * go after the seed, so a seed that fails deletes nothing. So do the grants
 * in the project folder (`/Project`) that count for nothing with the flag
 * off (drives/service.ts `deleteInertProjectFolderGrants`): with it on,
 * every grant there counts (A2.7), and a share that was inert must not
 * start to count at the switch. Only those made before the first switch
 * (`path_access_seed.at`): a share made while the flag was on before was
 * made to count. One log line names what the switch deleted.
 * The split also moves each agent's connector access rows into its file
 * (M5): it returns the hash of the rows, and the flag write refuses with 409
 * `agent_split_access_moved` when a row changed since, and with 409
 * `agent_split_head_moved` when the config head is no longer the version it
 * checked (null: no switch).
 * `foldersCount`: this write made `/Project` itself, so every share in it counted until now and stays.
 * A write that turns `path_access` off moves nothing back.
 */
async function splitBeforePathAccessOn(projectId: string, writes: FlagWrites, { foldersCount = false, ...opts }: { rowsWithFlag?: boolean; foldersCount?: boolean } = {}) {
  // Only these two keys decide what `path_access` resolves to (registry `requires`).
  if (!('path_access' in writes) && !('config_volume' in writes)) return null;
  const row = await loadProjectRow(projectId);
  if (!row || resolveFeatureFlag(row.metadata, 'path_access')) return null;
  const metadata = metadataAfterWrite(row.metadata, writes);
  if (!resolveFeatureFlag(metadata, 'path_access')) return null;
  await refuseReservedDriveNames(projectId);
  const split = await splitAgentsForPathAccess({ ...row, metadata }, opts);
  const seed = await seedPathAccess({ ...row, metadata });
  // AD86: with the flag on an agent with no role is a member (fail closed). Each agent with none gets the explicit
  // agent-default row first, the seed having made its service account, so nothing changes at the switch.
  const agentDefaults = await bindAgentDefaultRolesFor(projectId);
  // With the flag on, a merge of a session's held change names its revision: each open one gets revision 1.
  const stamped = await stampHeldRevisions(projectId);
  const oldPeople = await deleteOldPeopleGrants(projectId);
  // Only what was shared before the first switch: a share made while the flag was on before is the person's choice.
  const inertProjectFolder = await deleteInertProjectFolderGrants(projectId, projectFolderMade(row.metadata) && !foldersCount, seed.reseed ? new Date(seed.seededAt) : null);
  logger.info(
    `[path-access-switch] project ${projectId}: ${agentDefaults} agent(s) with no role given agent-default; ${seed.pruned} stale config grant(s), ${oldPeople} Drive share(s) with a person or a team from before 2026-11-03 and ${inertProjectFolder} inert /Project grant(s) deleted; ${stamped} open held change(s) given revision 1; ${split.access.moved} access row(s) in the agents' files, ${split.access.skipped} of agents the config does not declare skipped`,
  );
  return { access: split.access, versionId: split.versionId };
}

/**
 * Earlier keys (registry.ts RENAMED_FROM) a write stores with the flag's value instead of clearing:
 * an API replica or a rollback that still reads the old key sees the same choice. `kortix_bot`
 * stays stored with `kortix_v2_ux` until no released API reads it; then delete this entry.
 */
const MIRRORED_EARLIER: Partial<Record<FeatureFlagKey, readonly string[]>> = { kortix_v2_ux: ['kortix_bot'] };

/** The metadata a write of `config_volume` to on leaves, the fold included: what a dry run of the switch plans for. */
export async function metadataWithConfigVolume(project: { projectId: string; metadata: unknown }): Promise<Record<string, unknown>> {
  return metadataAfterWrite(project.metadata, { config_volume: true, ...((await pathAccessFoldsWith(project.projectId, true)) ? { path_access: true } : {}) });
}

/** The flags one write stores: the one asked for and, by the fold, `path_access` with `config_volume`. */
type FlagWrites = Partial<Record<FeatureFlagKey, boolean | null>>;

/** `metadata` once `writes` are written (and each flag's earlier keys cleared), as the SQL merge writes them. */
function metadataAfterWrite(metadata: unknown, writes: FlagWrites): Record<string, unknown> {
  const base = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  const experimental = { ...(base.experimental && typeof base.experimental === 'object' ? (base.experimental as Record<string, unknown>) : {}) };
  for (const [feature, enabled] of Object.entries(writes) as Array<[FeatureFlagKey, boolean | null]>) {
    for (const key of RENAMED_FROM[feature] ?? []) {
      if (enabled !== null && MIRRORED_EARLIER[feature]?.includes(key)) experimental[key] = enabled;
      else delete experimental[key];
    }
    if (enabled === null) delete experimental[feature];
    else experimental[feature] = enabled;
  }
  return { ...base, experimental };
}

/**
 * The fold (A8.5): whether writing `enabled` for `config_volume` also stores
 * `path_access` on. Yes when `config_volume` resolves on after the write and
 * the workspace may be switched ({@link pathAccessFoldsIn}). A workspace
 * switched already is written again: the merge changes nothing, and the
 * switch runs only from off.
 */
async function pathAccessFoldsWith(projectId: string, enabled: boolean | null): Promise<boolean> {
  const row = await loadProjectRow(projectId);
  if (!row || !pathAccessFoldsIn(row.metadata)) return false;
  return resolveFeatureFlag(metadataAfterWrite(row.metadata, { config_volume: enabled }), 'config_volume');
}

/** A flag turned on while the flag it builds on resolves off: the route answers 409 `feature_requires_flag`. */
/** An operator-only flag written by a caller that did not check for a platform operator. */
export class FeatureFlagOperatorOnlyError extends Error {
  readonly code = 'feature_operator_only';
  constructor(readonly feature: FeatureFlagKey) {
    super(`${feature} is managed by Kortix: only a platform operator sets it`);
  }
}

export class FeatureFlagRequiresError extends Error {
  readonly status = 409 as const;
  readonly code = 'feature_requires_flag' as const;
  constructor(
    readonly feature: FeatureFlagKey,
    readonly requires: FeatureFlagKey,
  ) {
    super(`'${feature}' needs '${requires}' on first.`);
    this.name = 'FeatureFlagRequiresError';
  }
}

/** Throws {@link FeatureFlagRequiresError} when `enabled` is true and the flag `feature` builds on resolves off. */
async function refuseWithoutRequiredFlag(projectId: string, feature: FeatureFlagKey, enabled: boolean | null): Promise<void> {
  const requires = requiredFeatureFlag(feature);
  if (!requires || enabled !== true) return;
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (row && !resolveFeatureFlag(row.metadata, requires)) throw new FeatureFlagRequiresError(feature, requires);
}
