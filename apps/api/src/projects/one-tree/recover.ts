/**
 * The switches to one tree whose process stopped (intent.ts): undone when
 * the flag was never stored, finished when it was. The job `one-tree-switch`
 * runs the tick (worker/jobs/one-tree-switch.ts).
 */
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { loadProjectRow } from '../lib/project-access';
import { endSwitch, keepSwitch, releaseSwitch, stoppedSwitches, type Switch, SwitchLostError } from './intent';
import { settleLateEdits } from './settle';
import { undoSwitch } from './undo';

const SWITCHES_PER_TICK = 5;

/** One tick: each stopped switch, one after another. One that fails is tried again later, and stops no other. */
export async function runOneTreeSwitchTick(): Promise<void> {
  for await (const s of stoppedSwitches(SWITCHES_PER_TICK)) {
    await recoverSwitch(s).catch(() => undefined);
  }
}

/** Go on from a switch whose process stopped, and answer how it ended. Throws when that failed: the job tries again. */
export async function recoverSwitch(s: Switch): Promise<'undone' | 'finished'> {
  const stop = keepSwitch(s);
  try {
    const undone = s.phase !== 'settling' && (await undoSwitch(s));
    if (!undone) await finishSwitch(s);
    logger.info(`[one-tree] project ${s.projectId}: a switch that stopped was ${undone ? 'undone' : 'finished'}`);
    return undone ? 'undone' : 'finished';
  } catch (err) {
    await gaveUp(s, err);
    throw err;
  } finally {
    stop();
  }
}

/** The boxes may still mount `/Project`, when the process stopped before the effects of the flag: they run first. */
async function finishSwitch(s: Switch): Promise<void> {
  const project = await loadProjectRow(s.projectId);
  if (project && resolveFeatureFlag(project.metadata, 'config_one_tree')) {
    const { runFeatureFlagToggleEffects } = await import('../../feature-flags/toggle-effects');
    await runFeatureFlagToggleEffects({ key: 'config_one_tree', projectId: s.projectId, accountId: project.accountId, metadata: project.metadata });
  }
  await settleLateEdits(s);
  await endSwitch(s);
}

/** Log the failure, and leave the switch to a later tick. */
export async function gaveUp(s: Switch, err: unknown): Promise<void> {
  // Whoever took it over goes on from it.
  if (err instanceof SwitchLostError) return;
  const what = s.phase === 'settling' ? 'reading the late edits failed; the backup keeps them' : 'taking its files back failed';
  logger.error(`[one-tree] project ${s.projectId}: a switch stopped and ${what}; the job tries again`, { attempts: s.attempts + 1, error: err instanceof Error ? err.name : typeof err, code: (err as { code?: unknown } | null)?.code ?? null });
  await releaseSwitch(s).catch(() => undefined);
}
