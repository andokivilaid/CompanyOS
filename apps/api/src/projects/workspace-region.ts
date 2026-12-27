// The workspace region: where a workspace's Files and its sessions'
// sandboxes run (`GET|PATCH /v1/workspaces/:id/region`, the CLI's `kortix
// workspaces region`, and the `us_region` feature flag "US sandboxes" on the
// Feature flags page, which writes through here). Placement itself is
// platform/services/sandbox-region.ts.
//
// A workspace chooses its region until it holds data somewhere: its Files
// volume, its config volume, or any session (a session's /workspace volume
// and sandbox stay where they started). After that the choice is fixed,
// because Platinum cannot mount a volume of one region on a box of another,
// and a move copies the Files (drives/region-move.ts): support runs it.
// A Drive row without a volume holds nothing yet, so a change moves the row
// along. The EU data boundary keeps every workspace of its account in `eu`.

import { configVolumes, drives, projectSessions } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { DataBoundaryError, accountDataBoundary } from '../accounts/data-boundary';
import {
  WORKSPACE_REGION_METADATA_KEY,
  offeredWorkspaceRegions,
  workspaceRegionChoice,
  workspaceRegionOfPlatinumRegion,
  type WorkspaceRegionId,
  type WorkspaceRegionOption,
} from '../platform/services/sandbox-region';
import { db } from '../shared/db';
import { platinumUsRegion } from '../shared/platinum-region';
import { metadataClearSubtreeKey, metadataMergeSubtree, projectsView, updateProjectRowsReturning, type ProjectRow } from '../workspaces/rows';

/** Why the region cannot change: the account's EU data boundary, or data the workspace already holds. */
export type WorkspaceRegionLock = 'data_boundary' | 'in_use';

export interface WorkspaceRegionView {
  /** Where the workspace's Files and new sessions run. */
  region: WorkspaceRegionId;
  /** The regions this deployment offers, home first. One entry: nothing to choose. */
  regions: WorkspaceRegionOption[];
  /** True when a PATCH to another offered region would succeed. */
  can_change: boolean;
  /** Why `can_change` is false while more than one region is offered; null otherwise. */
  locked_by: WorkspaceRegionLock | null;
}

export const WORKSPACE_REGION_LOCKED_CODE = 'workspace_region_locked';
export const INVALID_WORKSPACE_REGION_CODE = 'invalid_region';

/** A refused region change: 400 for a region this deployment does not offer, 409 for a workspace that holds data. */
export class WorkspaceRegionError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code: typeof WORKSPACE_REGION_LOCKED_CODE | typeof INVALID_WORKSPACE_REGION_CODE,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceRegionError';
  }
}

interface RegionFacts {
  /** The Files volume's region, when the volume exists. */
  filesRegion: WorkspaceRegionId | null;
  inUse: boolean;
}

async function regionFacts(projectId: string): Promise<RegionFacts> {
  const [[drive], [config], [session]] = await Promise.all([
    db
      .select({ region: drives.platinumVolumeRegion, volumeId: drives.platinumVolumeId })
      .from(drives)
      .where(and(eq(drives.projectId, projectId), eq(drives.kind, 'project')))
      .limit(1),
    db.select({ projectId: configVolumes.projectId }).from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1),
    db.select({ sessionId: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, projectId)).limit(1),
  ]);
  const filesRegion = drive?.volumeId ? workspaceRegionOfPlatinumRegion(drive.region) : null;
  return { filesRegion, inUse: filesRegion !== null || Boolean(config) || Boolean(session) };
}

/** True when `metadata.region` and the `us_region` override both name `region`. */
function storedChoiceIs(metadata: unknown, region: WorkspaceRegionId): boolean {
  const m = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, unknown>;
  const experimental = (m.experimental && typeof m.experimental === 'object' ? m.experimental : {}) as Record<string, unknown>;
  return m[WORKSPACE_REGION_METADATA_KEY] === region && experimental.us_region === (region === 'us');
}

export async function readWorkspaceRegion(project: Pick<ProjectRow, 'projectId' | 'accountId' | 'metadata'>): Promise<WorkspaceRegionView> {
  const regions = offeredWorkspaceRegions();
  const [boundary, facts] = await Promise.all([accountDataBoundary(project.accountId), regionFacts(project.projectId)]);
  const region = facts.filesRegion ?? (boundary ? 'eu' : workspaceRegionChoice(project.metadata));
  const lockedBy: WorkspaceRegionLock | null = regions.length < 2 ? null : boundary ? 'data_boundary' : facts.inUse ? 'in_use' : null;
  return { region, regions, can_change: regions.length > 1 && lockedBy === null, locked_by: lockedBy };
}

/**
 * Sets the workspace's region. Asking for the region it already has succeeds
 * without a write, also while locked. Throws {@link WorkspaceRegionError} or
 * {@link DataBoundaryError} (`sandbox_region`) when refused.
 */
export async function setWorkspaceRegion(
  project: Pick<ProjectRow, 'projectId' | 'accountId' | 'metadata'>,
  region: WorkspaceRegionId,
  options: { clear?: boolean } = {},
): Promise<{ view: WorkspaceRegionView; changed: boolean; before: WorkspaceRegionId }> {
  const before = await readWorkspaceRegion(project);
  if (!before.regions.some((r) => r.id === region)) {
    throw new WorkspaceRegionError(400, INVALID_WORKSPACE_REGION_CODE, `This deployment does not offer the region '${region}'.`);
  }
  // The region it already has: nothing moves, so no lock applies. Return
  // without a write only while both stored keys already say so; otherwise
  // write them, so the flag shows where the workspace really runs (an old
  // `us_region` override could say off while the Files live in us-east).
  if (region === before.region && !options.clear && storedChoiceIs(project.metadata, region)) {
    return { view: before, changed: false, before: before.region };
  }
  if (region !== before.region && before.locked_by === 'data_boundary') throw new DataBoundaryError('sandbox_region');
  if (region !== before.region && before.locked_by === 'in_use') {
    throw new WorkspaceRegionError(
      409,
      WORKSPACE_REGION_LOCKED_CODE,
      'This workspace already has Files or sessions in its region, so the region cannot change here. Contact support@kortix.com to move it.',
    );
  }
  // One statement, two keys kept equal: `metadata.region` (placement) and the
  // `us_region` feature flag override (Feature flags page). `clear` (the
  // flag's reset) removes both, so the workspace follows the deployment default.
  const metadata = options.clear
    ? sql`(${metadataClearSubtreeKey('experimental', 'us_region')}) - ${WORKSPACE_REGION_METADATA_KEY}`
    : sql`(${metadataMergeSubtree('experimental', { us_region: region === 'us' })}) || ${JSON.stringify({ [WORKSPACE_REGION_METADATA_KEY]: region })}::jsonb`;
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, project.projectId), { metadata, updatedAt: new Date() });
  // A Drive row without a volume holds nothing: it follows the choice. A
  // concurrent first Files open that already read the old region keeps it;
  // the volume then decides placement (sandbox-region.ts resolveSessionPlacement).
  await db
    .update(drives)
    .set({ platinumVolumeRegion: region === 'us' ? platinumUsRegion() : null, updatedAt: new Date() })
    .where(and(eq(drives.projectId, project.projectId), eq(drives.kind, 'project'), isNull(drives.platinumVolumeId)));
  return { view: await readWorkspaceRegion(row ?? project), changed: region !== before.region, before: before.region };
}
