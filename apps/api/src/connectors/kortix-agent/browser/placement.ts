/**
 * Where a Kortix browser runs when its settings name no region: next to the
 * workspace's session boxes. Every agent-browser command is a CDP round trip
 * between the box and the browser, so a browser across an ocean from its box
 * pays that distance on every click (dev, 2026-12-05: a US box driving a browser
 * in the EU home region, 261 ms median per command).
 *
 * Only where Chromium runs moves: the network exit stays the settings' country
 * (a saved profile keeps its sticky exit). A region the settings name wins.
 */
import { eq } from 'drizzle-orm';
import { resolveSessionPlacement } from '../../../platform/services/sandbox-region';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { projectsView } from '../../../workspaces/rows';

/** The Platinum region of the workspace's session boxes, or null for Platinum's home region. */
export async function sessionBoxRegion(projectId: string, projectMetadata?: unknown): Promise<string | null> {
  try {
    let metadata = projectMetadata;
    if (metadata === undefined) {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
      metadata = row?.metadata ?? null;
    }
    return (await resolveSessionPlacement(projectId, metadata)).location ?? null;
  } catch (error) {
    // The boxes' own placement refused (an EU boundary over Files elsewhere): no browser region from it.
    logger.info('[browser] no session box region for the browser', { project_id: projectId, error: String(error).slice(0, 200) });
    return null;
  }
}

/** The create fields with the region filled from the session boxes when the settings named none. */
export async function placeNextToBoxes(fields: Record<string, unknown>, projectId: string, projectMetadata?: unknown): Promise<Record<string, unknown>> {
  if (typeof fields.region === 'string' && fields.region) return fields;
  const region = await sessionBoxRegion(projectId, projectMetadata);
  return region ? { ...fields, region } : fields;
}
