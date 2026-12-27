/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): how the git export of config volumes
 * (Config Volume Plan P7.1) retries.
 *
 * - The remote refuses the push: `retrying`, `push_rejected`, the retry after
 *   1 then 2 minutes; the run after the refusal ends exports.
 * - The tip moves between the fetch and the push: the push is refused (no
 *   force), and the next tick commits on the new tip.
 *
 * How failures count (24 h to `failed`, skips are not failures):
 * `integration-config-git-export-failures.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { setConfigExportBeforePush } = await import('../projects/config-git-export/writer');
const { THREE, at, fileAt, git, install, log, out, remove, root, statusOf, tipOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-retries');
  install();
});
afterAll(remove);

describe('the config git export retries', () => {
  test('the remote refuses the push: retrying with a 1 then 2 minute backoff; the run after the refusal exports', async () => {
    const w = await workspace(THREE);
    const seed = tipOf(w.bare);
    const hook = join(w.bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "synthetic refusal" >&2\nexit 1\n');
    chmodSync(hook, 0o755);

    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'push_rejected', nextAttemptAt: at(1).toISOString() });

    // Before its retry time the project is not looked at.
    await runConfigGitExportTick(at(0.5));
    expect(await statusOf(w.projectId)).toMatchObject({ attempts: 1, nextAttemptAt: at(1).toISOString() });

    await runConfigGitExportTick(at(1));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 2, lastErrorCode: 'push_rejected', nextAttemptAt: at(3).toISOString() });

    rmSync(hook);
    await runConfigGitExportTick(at(3));
    expect(log(w.bare, 'main', 3).map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(3), v(2), v(1)]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastErrorCode: null, nextAttemptAt: null, lastVersionId: v(3) });
  });

  test('a tip moved by a push that is not config: the push is refused, never forced, and the next tick commits on the new tip', async () => {
    const w = await workspace(THREE);
    const work = join(root, `${w.projectId}-other`);
    git(root, 'clone', '-q', w.bare, work);
    let moved = '';
    setConfigExportBeforePush(async (target) => {
      if (moved || target.project.projectId !== w.projectId) return;
      writeFileSync(join(work, 'notes', 'plan.txt'), 'changed meanwhile\n');
      git(work, 'commit', '-q', '-am', 'a push that is not config');
      git(work, 'push', '-q', 'origin', 'main');
      moved = out(work, 'rev-parse', 'HEAD');
    });
    try {
      await runConfigGitExportTick(at(0));
    } finally {
      setConfigExportBeforePush(null);
    }
    expect(tipOf(w.bare)).toBe(moved);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', lastErrorCode: 'tip_moved', nextAttemptAt: at(0).toISOString(), attempts: 0 });

    await runConfigGitExportTick(at(0.5));
    const commits = log(w.bare, 'main', 4);
    expect(commits[3]!.sha).toBe(moved);
    expect(commits.slice(0, 3).map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(3), v(2), v(1)]);
    expect(fileAt(w.bare, 'main', 'notes/plan.txt').toString()).toBe('changed meanwhile\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
  });
});
