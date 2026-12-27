/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): how the git export of config volumes
 * (Config Volume Plan P7.1) counts failures.
 *
 * - 24 h of failures turn it `failed`; only a new version retries it.
 * - A failure after skips counts from 1: skips carried in `attempts` are not
 *   failures.
 * - A listing that only counts the paths git cannot keep is no failure when
 *   it fails: the version is pushed, the run is `ok`, the row keeps its
 *   code, and the log names the error.
 *
 * Such a failed listing after an `ok` row without the code:
 * `integration-config-git-export-status.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { configGitExports } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { logger } = await import('../lib/logger');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, THREE, at, fake, fileAt, install, log, remove, retireAll, setHead, statusOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-failures');
  install();
});
afterAll(remove);

describe('the config git export failure count', () => {
  test('24 hours of failures turn the export failed; only a new version retries it', async () => {
    const w = await workspace(THREE);
    const hook = join(w.bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    // 28 failures in a row: 1+2+4+8+16+32 minutes, then 22 × 60 minutes = 1,383 minutes of failing.
    await db.insert(configGitExports).values({ projectId: w.projectId, status: 'retrying', attempts: 28, nextAttemptAt: at(0), lastErrorCode: 'push_rejected' });

    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 29, nextAttemptAt: at(60).toISOString() });
    await runConfigGitExportTick(at(60));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 30, nextAttemptAt: null, failedHeadVersionId: v(3) });

    rmSync(hook);
    await runConfigGitExportTick(at(600));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 30 });

    const v4 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(601));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v4, failedHeadVersionId: null });
    expect(log(w.bare, 'main', 1)[0]!.body).toContain(`Kortix-Config-Version: ${v4}`);
  });

  test('a failure after skips counts one failure: the skips carried in attempts never make it fail early', async () => {
    const w = await workspace(THREE);
    // Seven skips in a row (flag off), then the flag came back on.
    await db.insert(configGitExports).values({ projectId: w.projectId, status: 'skipped', attempts: 7, lastErrorCode: 'flag_off', nextAttemptAt: at(0) });
    const hook = join(w.bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'push_rejected', nextAttemptAt: at(1).toISOString() });
    rmSync(hook);
  });

  test('a listing that only counts the paths git cannot keep fails: the version is pushed, ok, the row keeps path_skipped, and the log names the error', async () => {
    // The project the test before left retrying must not take the one fault.
    await retireAll();
    const w = await workspace([{}, { ...BASE, 'skills/x/.git/config': '[core]\n' }]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });

    // The next version changes another file; the one listing that would count its paths fails.
    const v2 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    await setHead(w.projectId, v2);
    fake.inject(/^list \/$/, 500, 'internal');
    const seen = fake.reads.length;
    const warned: Array<[string, unknown]> = [];
    const spy = spyOn(logger, 'warn').mockImplementation((message: unknown, meta?: unknown) => void warned.push([String(message), meta]));
    await runConfigGitExportTick(at(1)).finally(() => spy.mockRestore());

    expect(fake.reads.slice(seen).filter((r) => r.route === 'list')).toEqual([{ route: 'list', path: '/', at: v2 }]);
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(fileAt(w.bare, 'main', 'prompts/a.md').toString()).toBe('A.\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, attempts: 0, lastErrorCode: 'path_skipped' });
    expect(warned.filter(([line]) => line.includes(w.projectId))).toEqual([
      [`[config-git-export] project ${w.projectId}: counting the paths git cannot keep in version ${v2} failed; the status keeps its code`, { error: 'DriveStorageError (internal)' }],
    ]);
  });
});
