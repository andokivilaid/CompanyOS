import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * Where a workspace's Files and its sessions' sandboxes run: `eu` (Europe,
 * the home region) or `us` (United States). It does not move the Kortix API,
 * the database or the archives.
 */
export type WorkspaceRegionId = 'eu' | 'us';

export interface WorkspaceRegionOption {
  id: WorkspaceRegionId;
  /** English display name: `Europe`, `United States`. */
  name: string;
}

/** The regions a deployment offers (`GET /v1/platform/regions`). */
export interface WorkspaceRegions {
  /** Home region first. One entry: a new workspace has nothing to choose. */
  regions: WorkspaceRegionOption[];
  /** The region a new workspace gets when its create names none. */
  default: WorkspaceRegionId;
}

/** One workspace's region (`GET /v1/workspaces/:id/region`). */
export interface WorkspaceRegion {
  /** Where the workspace's Files and new sessions run. */
  region: WorkspaceRegionId;
  /** The regions this deployment offers, home first. */
  regions: WorkspaceRegionOption[];
  /** True when {@link setWorkspaceRegion} to another offered region would succeed. */
  can_change: boolean;
  /**
   * Why the region cannot change while more than one region is offered:
   * `data_boundary` (the account keeps its data in the EU) or `in_use` (the
   * workspace already has Files or sessions; support moves it). Null otherwise.
   */
  locked_by: 'data_boundary' | 'in_use' | null;
}

/** The regions this deployment offers, and the default of a new workspace. Needs no workspace. */
export async function listWorkspaceRegions(): Promise<WorkspaceRegions> {
  return unwrap(await backendApi.get<WorkspaceRegions>('/platform/regions'));
}

/** The workspace's region, the regions offered, and whether it can change. Any member reads it. */
export async function getWorkspaceRegion(workspaceId: string): Promise<WorkspaceRegion> {
  return unwrap(await backendApi.get<WorkspaceRegion>(`/workspaces/${workspaceId}/region`));
}

/**
 * Sets the workspace's region (project.settings.write). Asking for the region
 * it has succeeds and changes nothing. Rejects with an `ApiError`: `400
 * invalid_region` (not offered), `403 data_boundary` (`us` while the account
 * keeps its data in the EU), `409 workspace_region_locked` (the workspace
 * already has Files or sessions).
 */
export async function setWorkspaceRegion(workspaceId: string, region: WorkspaceRegionId): Promise<WorkspaceRegion> {
  return unwrap(await backendApi.patch<WorkspaceRegion>(`/workspaces/${workspaceId}/region`, { region }));
}
