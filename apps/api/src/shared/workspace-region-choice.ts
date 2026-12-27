// The workspace region choice (`eu` | `us`). Cycle-free: it imports only
// configuration, so accounts/data-boundary.ts can read it, while
// platform/services/sandbox-region.ts (which imports the boundary) re-exports
// it and adds placement.

import { config } from '../config';
import { isPlatinumConfigured } from './platinum';
import { platinumUsRegion } from './platinum-region';

/**
 * A workspace's region: where its Files and its sessions' sandboxes run.
 * Public ids, stable on the wire. `eu` is the Platinum home region; `us` is
 * the deployment's KORTIX_PLATINUM_US_REGION. Neither says where the API,
 * the database or the archives run.
 */
export type WorkspaceRegionId = 'eu' | 'us';

export interface WorkspaceRegionOption {
  id: WorkspaceRegionId;
  name: string;
}

/** `projects.metadata` key of the workspace's chosen region. */
export const WORKSPACE_REGION_METADATA_KEY = 'region';

const EUROPE: WorkspaceRegionOption = { id: 'eu', name: 'Europe' };
const UNITED_STATES: WorkspaceRegionOption = { id: 'us', name: 'United States' };

/**
 * The regions this deployment offers a workspace, home first. Europe alone
 * when Platinum has no US region configured: then there is nothing to choose.
 */
export function offeredWorkspaceRegions(): WorkspaceRegionOption[] {
  return isPlatinumConfigured() && platinumUsRegion() !== null ? [EUROPE, UNITED_STATES] : [EUROPE];
}

export function isWorkspaceRegionId(value: unknown): value is WorkspaceRegionId {
  return value === 'eu' || value === 'us';
}

/**
 * The region the workspace asks for, in this order: `metadata.region`; then
 * `metadata.experimental.us_region`, stored by the retired `us_region`
 * feature flag (2026-12-04); then the deployment default
 * (KORTIX_PLATINUM_US_REGION_DEFAULT). `us` only while the deployment offers
 * it. What a workspace's Files and boxes do is `resolveSessionPlacement` (platform/services/sandbox-region.ts):
 * Files already created decide over this choice.
 */
export function workspaceRegionChoice(projectMetadata: unknown): WorkspaceRegionId {
  if (!offeredWorkspaceRegions().some((r) => r.id === 'us')) return 'eu';
  const metadata = (projectMetadata && typeof projectMetadata === 'object' ? projectMetadata : {}) as Record<string, unknown>;
  const stored = metadata[WORKSPACE_REGION_METADATA_KEY];
  if (isWorkspaceRegionId(stored)) return stored;
  const experimental = metadata.experimental as Record<string, unknown> | undefined;
  const legacy = experimental && typeof experimental === 'object' ? experimental.us_region : undefined;
  if (typeof legacy === 'boolean') return legacy ? 'us' : 'eu';
  return config.KORTIX_PLATINUM_US_REGION_DEFAULT ? 'us' : 'eu';
}

/** The public id of a Platinum region key (`null` = the home region). */
export function workspaceRegionOfPlatinumRegion(region: string | null | undefined): WorkspaceRegionId {
  return region && !region.startsWith('eu') ? 'us' : 'eu';
}
