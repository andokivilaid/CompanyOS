/**
 * A local stack's API address changes with every start (platform/dev-tunnel-stamp.ts),
 * and a box keeps the one it was created with. So a box an earlier run made
 * takes a message and can never answer it. When that run is gone and the
 * session's files are on its volume, the box is stopped, retired and removed:
 * the open that the delivery runs next boots a new one on the same files and
 * chat. Deployed environments have one stable address and never get here.
 */
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { logger } from '../../lib/logger';
import { devTunnelGone, onDevTunnel, staleDevTunnel } from '../../platform/dev-tunnel-stamp';
import { getProvider } from '../../platform/providers';
import { isRetiredSandboxRow } from '../../platform/services/retired-sandbox-row';
import { WORKSPACE_VOLUME_SESSION_KEY, workspaceVolumeHoldReason } from '../../platform/services/workspace-volume';
import { db } from '../../shared/db';
import { claimManualSandboxStop, releaseSandboxStopClaim } from '../reaping/box-queries';
import { retireStoppedVolumeBox } from '../reaping/idle-volume-retire';
import { isAlreadyNotRunning } from '../reaping/policy';
import { applyStoppedState } from '../reaping/sandbox-state-sync';
import { abortLiveTurnBeforeStop, flushDriveSyncBeforeStop } from '../reaping/stop-box';

/** How long a delivery waits for the stopped box's last files to reach the volume. */
const SAVE_WAIT_MS = 20_000;

export type StaleTunnelBox =
  /** The box calls this stack, or the session has none. */
  | 'fresh'
  /** The old box is gone: the next open boots a new one. */
  | 'replaced'
  /** Its last files are not saved yet, or the stop did not land: try the message again later. */
  | 'waiting'
  /** It cannot be swapped: another stack still runs it, or its files live only on it. */
  | 'stale';

export async function settleStaleTunnelBox(sessionId: string, { saveWaitMs = SAVE_WAIT_MS } = {}): Promise<StaleTunnelBox> {
  // No read unless this stack runs on a quick tunnel.
  if (!onDevTunnel()) return 'fresh';
  const [box] = await db
    .select({
      sandboxId: sessionSandboxes.sandboxId,
      externalId: sessionSandboxes.externalId,
      provider: sessionSandboxes.provider,
      status: sessionSandboxes.status,
      config: sessionSandboxes.config,
      metadata: sessionSandboxes.metadata,
      sessionMetadata: projectSessions.metadata,
    })
    .from(sessionSandboxes)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
    .where(eq(sessionSandboxes.sessionId, sessionId))
    .limit(1);
  // A retired row has no box left; its stamp names the one that is gone.
  if (!box || isRetiredSandboxRow(box)) return 'fresh';
  const tunnel = staleDevTunnel(box.config);
  if (!tunnel) return 'fresh';

  const { sandboxId, externalId } = box;
  const onVolume = WORKSPACE_VOLUME_SESSION_KEY in ((box.sessionMetadata ?? {}) as Record<string, unknown>);
  const refuse = (reason: string): StaleTunnelBox => {
    logger.warn('[session-lifecycle] a box of an earlier dev tunnel cannot be swapped', { sessionId, tunnel, reason });
    return 'stale';
  };
  if (!externalId || box.provider !== 'platinum' || !onVolume) return refuse('its files are not on a volume');
  if (!(await devTunnelGone(tunnel))) return refuse('that stack may still run');

  if (box.status === 'active') {
    const stopped = await stopOldBox({ sandboxId, sessionId, externalId, provider: box.provider, metadata: box.metadata });
    if (stopped !== 'stopped') return stopped === 'unsynced' ? refuse('its drive changes did not go up') : 'waiting';
  } else if (box.status !== 'stopped') {
    return refuse(`its row is ${box.status}`);
  }

  // The stop writes the last files to the volume; the save lands a moment later.
  const deadline = Date.now() + saveWaitMs;
  let hold = await workspaceVolumeHoldReason(sessionId, box.sessionMetadata);
  while (hold && Date.now() < deadline) {
    await Bun.sleep(2_000);
    hold = await workspaceVolumeHoldReason(sessionId, box.sessionMetadata);
  }
  if (hold) {
    logger.warn('[session-lifecycle] a box of an earlier dev tunnel waits for its files to save', { sessionId, reason: hold });
    return 'waiting';
  }
  if (!(await retireStoppedVolumeBox(sandboxId, externalId, new Date()))) return 'waiting';
  logger.info('[session-lifecycle] swapped a box of an earlier dev tunnel', { sessionId, tunnel });
  return 'replaced';
}

/** Stop the box as an idle stop does. A turn still open on it is settled: its end could never be reported. */
async function stopOldBox(box: {
  sandboxId: string; sessionId: string; externalId: string; provider: 'platinum'; metadata: unknown;
}): Promise<'stopped' | 'unsynced' | 'failed'> {
  const token = randomUUID();
  if (!(await claimManualSandboxStop(box.sandboxId, token))) return 'failed';
  try {
    await abortLiveTurnBeforeStop(box);
    if (!(await flushDriveSyncBeforeStop(box))) {
      await releaseSandboxStopClaim(box.sandboxId, token);
      return 'unsynced';
    }
    await getProvider(box.provider).stop(box.externalId).catch((error) => {
      if (!isAlreadyNotRunning(error)) throw error;
    });
    // Not `manual`: nobody asked for a stop, so the message still wakes the session.
    await applyStoppedState({ sandboxId: box.sandboxId, sessionId: box.sessionId, externalId: box.externalId, stopReason: 'unusable_runtime_state' });
    return 'stopped';
  } catch (error) {
    await releaseSandboxStopClaim(box.sandboxId, token);
    logger.warn('[session-lifecycle] stop of an earlier dev tunnel box failed', { sessionId: box.sessionId, error: error instanceof Error ? error.message : String(error) });
    return 'failed';
  }
}
