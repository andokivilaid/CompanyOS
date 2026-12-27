/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): which projects a tick of the config
 * git export (Config Volume Plan P7.1) looks at.
 *
 * - Archived workspaces are never candidates: ten of them with the lowest
 *   ids do not keep an active one out of the first tick.
 * - A skip backs off (10, 20 … minutes): thirty skipped projects do not keep
 *   a due retry out of its tick.
 *
 * In what order, and a run that throws: `integration-config-git-export-order.test.ts`.
 *
 * Every test removes the volume rows of the tests before it (`retireAll`),
 * so only its own projects compete for the ten places of a tick.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';

const { sql } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { archive, at, bareRepo, install, log, remoteHook, remove, retireAll, setFlag, statusOf, trailerOf, v, workspacesById } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-schedule');
  install();
});
afterAll(remove);
beforeEach(retireAll);

describe('the config git export schedule', () => {
  test('ten archived workspaces with lower ids: the active one exports in the first tick', async () => {
    // An archived workspace keeps its remote out of it: it is never looked at, whatever it holds.
    const all = await workspacesById(11, { repo: false });
    const archived = all.slice(0, 10);
    for (const w of archived) await archive(w.projectId);
    const active = all.at(-1)!;
    const bare = bareRepo(`${active.projectId}-active`);
    await db.execute(sql`UPDATE kortix.projects SET repo_url = ${bare} WHERE project_id = ${active.projectId}::uuid`);

    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(bare, 'main', 1)[0]!.body)).toBe(v(3));
    expect(await statusOf(active.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
  });

  test('skips back off 10, then 20 minutes: thirty skipped projects do not keep a due retry out of its tick', async () => {
    const all = await workspacesById(31, { repo: false, flag: false });
    const retry = all.at(-1)!;
    const skipped = all.slice(0, 30);
    const bare = bareRepo(`${retry.projectId}-retry`);
    await db.execute(sql`UPDATE kortix.projects SET repo_url = ${bare} WHERE project_id = ${retry.projectId}::uuid`);
    await setFlag(retry.projectId, true);
    const hook = remoteHook(bare, 'exit 1\n');

    // Four ticks look at all 31: thirty skipped, the last one refused.
    for (let i = 0; i < 4; i++) await runConfigGitExportTick(at(0));
    expect(await statusOf(skipped[0]!.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off', attempts: 1, nextAttemptAt: at(10).toISOString() });
    expect(await statusOf(retry.projectId)).toMatchObject({ status: 'retrying', lastErrorCode: 'push_rejected', nextAttemptAt: at(1).toISOString() });

    rmSync(hook);
    await runConfigGitExportTick(at(1));
    expect(await statusOf(retry.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });

    // The second skip in a row waits 20 minutes.
    for (let i = 0; i < 3; i++) await runConfigGitExportTick(at(10));
    expect(await statusOf(skipped[29]!.projectId)).toMatchObject({ status: 'skipped', attempts: 2, nextAttemptAt: at(30).toISOString() });
  });
});
