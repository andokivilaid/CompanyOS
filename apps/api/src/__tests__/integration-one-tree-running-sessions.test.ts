/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the boxes that
 * run while a workspace moves to one tree. Each is told first, so its files
 * are in `/workspace` before `/drives/project` leaves it. A box that does not
 * answer keeps the folder no longer than the bound.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects, projectSessions } = await import('@kortix/db');
const reload = await import('../projects/lib/session-reload');
const { setOneTreeWaitForTests } = await import('../projects/lib/config-convergence-triggers');
const { runFeatureFlagToggleEffects } = await import('../feature-flags/toggle-effects');
const { db } = await import('../shared/db');
const { platinum } = await import('./helpers/config-import');
const { bindRole, customRole, installFollowSuite, MERGER_ACTIONS, mountOf, person, runningBox, world } = await import('./helpers/project-folder-follow');

installFollowSuite('one-tree-running-sessions');

const converge = spyOn(reload, 'convergeSandboxConfig');
afterEach(() => {
  converge.mockReset();
  setOneTreeWaitForTests(null);
  platinum.reset();
});

async function movedWorkspace(label: string) {
  const w = await world(label);
  const launcher = await person(w, 'launcher');
  await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
  const box = await runningBox(w, launcher);
  await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, box.sessionId));
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  const previousMetadata = row!.metadata as Record<string, unknown>;
  const metadata = { ...previousMetadata, path_access_seed: { version: 'v', at: '2026-12-25T00:00:00.000Z' }, experimental: { config_volume: true, path_access: true, config_one_tree: true } };
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  const flip = (previous: unknown = previousMetadata) => runFeatureFlagToggleEffects({ key: 'config_one_tree', projectId: w.projectId, accountId: w.accountId, metadata, previousMetadata: previous });
  return { box, metadata, flip };
}

describe('the move to one tree and the boxes that run', () => {
  test('the box is asked while it still holds /drives/project, and loses it only after its answer; no empty folder stays', async () => {
    const { box, flip } = await movedWorkspace('order');
    const held: boolean[] = [];
    converge.mockImplementation(async (sessionId) => {
      expect(sessionId).toBe(box.sessionId);
      held.push(mountOf(box) !== null);
      await Bun.sleep(150);
      held.push(mountOf(box) !== null);
      return null;
    });
    await flip();
    expect(held.slice(0, 2)).toEqual([true, true]);
    expect(mountOf(box)).toBeNull();
    // `rmdir` alone: it takes neither a folder with a file nor a mount.
    expect(platinum.execs.some((script) => /rmdir \S*\/drives\/project/.test(script))).toBe(true);
    expect(platinum.execs.join('\n')).not.toContain('rm -r');
  });

  test('a box that never answers, and one that fails, do not hold the folder past the bound', async () => {
    setOneTreeWaitForTests(50);
    for (const answer of [() => new Promise<never>(() => {}), () => Promise.reject(new Error('unreachable'))]) {
      const { box, flip } = await movedWorkspace('bound');
      converge.mockImplementation(answer);
      const started = Date.now();
      await flip();
      expect(mountOf(box)).toBeNull();
      expect(Date.now() - started).toBeLessThan(10_000);
    }
  });

  test('a write that leaves it on asks no box again', async () => {
    const { box, flip, metadata } = await movedWorkspace('again');
    converge.mockResolvedValue(null);
    await flip(metadata);
    expect(converge).not.toHaveBeenCalled();
    expect(mountOf(box)).toBeNull();
  });
});
