/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the git export of config volumes
 * (Config Volume Plan P7.1, projects/config-git-export/).
 *
 * - A managed repository: three versions (one adds, one edits, one removes a
 *   config file) are three commits on `main`, oldest first, each with the
 *   version's author, message and `Kortix-Config-Version` trailer. A file
 *   that is not config is never touched; a config file git holds that the
 *   volume held and dropped is removed.
 * - An own repository: the commits land on branch `kortix`, created from
 *   `main`; `main` is unchanged; a config file the volume never held stays.
 * - An own repository with no commit at all: `kortix` is a root commit.
 * - A binary config file and an executable file round-trip byte for byte,
 *   with their mode.
 *
 * The status row (a lost row, no remote, the flag off, a covered head):
 * `integration-config-git-export-status.test.ts`. Refusals, backoff and a
 * moved tip: `…-retries.test.ts`. How failures count: `…-failures.test.ts`.
 * Which projects a tick looks at: `…-schedule.test.ts`, and in what order:
 * `…-order.test.ts`. How a commit's paths are built: `…-paths.test.ts`, and
 * folders: `…-folders.test.ts`. Paths git cannot keep: `…-skips.test.ts`.
 * Which paths the export may touch, and drift: `…-scope.test.ts`. The
 * trailer anchor and a landed push: `…-anchor.test.ts`. The workspace
 * validator: `…-validator.test.ts`, and how the manifest's text declares
 * one: `…-manifest.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, THREE, at, fake, fileAt, filesAt, install, log, out, remove, root, setHead, statusOf, tipOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export');
  install();
});
afterAll(remove);

describe('the config git export', () => {
  test('a managed repository: three versions are three commits on main, in order, with author, message and trailer; files that are not config stay', async () => {
    const w = await workspace(THREE);
    const seed = tipOf(w.bare);
    // Version 1 added the skill and dropped the old workflow (the path index names both).
    await recordVersionPaths(w.projectId, v(1), ['skills/notes/SKILL.md', 'workflows/old.yaml'], { kind: 'person', id: 'user-synthetic-1', label: 'Ada Example' }, 'Add the notes skill', at(-30));
    fake.onBehalfOf.set(v(2), { kind: 'agent', id: 'session-synthetic-2', label: 'Writer agent' });
    fake.messages.set(v(2), 'Sharpen the writer prompt');

    expect(await runConfigGitExportTick(at(0))).toBeGreaterThanOrEqual(3);

    const commits = log(w.bare, 'main', 4).reverse();
    expect(commits[0]!.sha).toBe(seed);
    const [add, edit, remove] = commits.slice(1);
    expect(add).toMatchObject({ author: 'Ada Example', email: 'noreply@kortix.ai' });
    expect(add!.body).toBe(`Add the notes skill\n\nKortix-Config-Version: ${v(1)}\nKortix-Actor: user-synthetic-1\nKortix-Session: none`);
    expect(edit).toMatchObject({ author: 'Writer agent', email: 'noreply@kortix.ai' });
    expect(edit!.body).toBe(`Sharpen the writer prompt\n\nKortix-Config-Version: ${v(2)}\nKortix-Actor: none\nKortix-Session: session-synthetic-2`);
    expect(remove).toMatchObject({ author: 'Kortix', email: 'noreply@kortix.ai' });
    expect(remove!.body).toBe(`Config version ${v(3)}\n\nKortix-Config-Version: ${v(3)}\nKortix-Actor: none\nKortix-Session: none`);

    // The first commit: the skill added, the config file the volume dropped removed, nothing else changed.
    expect(filesAt(w.bare, add!.sha)).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt', 'skills/notes/SKILL.md']);
    expect(fileAt(w.bare, edit!.sha, 'agents/writer.md').toString()).toBe('You write well.\n');
    expect(filesAt(w.bare, 'main')).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt']);
    for (const path of ['README.md', 'apps/site/index.html', 'notes/plan.txt']) {
      expect(out(root, '--git-dir', w.bare, 'rev-parse', `main:${path}`)).toBe(out(root, '--git-dir', w.bare, 'rev-parse', `${seed}:${path}`));
    }
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: remove!.sha, attempts: 0, lastErrorCode: null });

    // Nothing new: the next tick commits nothing.
    await runConfigGitExportTick(at(1));
    expect(tipOf(w.bare)).toBe(remove!.sha);
  });

  test('an own repository: the commits land on branch kortix, created from main; main is unchanged; a config file the volume never held stays', async () => {
    const w = await workspace(THREE, { managed: false, indexed: true });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare, 'main')).toBe(seed);
    const commits = log(w.bare, 'kortix', 4).reverse();
    expect(commits[0]!.sha).toBe(seed);
    expect(commits.slice(1).map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(1), v(2), v(3)]);
    expect(filesAt(w.bare, 'kortix')).toEqual(['README.md', 'agents/writer.md', 'apps/site/index.html', 'kortix.yaml', 'notes/plan.txt', 'workflows/old.yaml']);
  });

  test('an own repository with no commit at all: branch kortix starts as a root commit', async () => {
    const w = await workspace(THREE, { managed: false, gitFiles: null, indexed: true });
    await runConfigGitExportTick(at(0));
    const commits = log(w.bare, 'kortix', 5).reverse();
    expect(commits.map((c) => c.body.match(/Kortix-Config-Version: (\S+)/)?.[1])).toEqual([v(1), v(2), v(3)]);
    expect(out(root, '--git-dir', w.bare, 'rev-list', '--max-parents=0', 'kortix')).toBe(commits[0]!.sha);
    expect(filesAt(w.bare, 'kortix')).toEqual(['agents/writer.md', 'kortix.yaml']);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
  });

  test('a binary config file and an executable one round-trip byte for byte, with their mode', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x9f, 0x0a]);
    const w = await workspace([{}, { ...BASE, 'skills/notes/logo.png': bytes, 'tools/run.sh': '#!/bin/sh\necho run\n' }]);
    fake.modesAt.set(v(1), new Map([['tools/run.sh', 0o755]]));
    const v2 = fake.land(w.volumeId, { 'skills/notes/logo.png': new Uint8Array([...bytes, 0x00, 0x01]) } as unknown as Record<string, string>);
    await setHead(w.projectId, v2);

    await runConfigGitExportTick(at(0));
    const [second, first] = log(w.bare, 'main', 2);
    expect(Buffer.compare(fileAt(w.bare, first!.sha, 'skills/notes/logo.png'), Buffer.from(bytes))).toBe(0);
    expect(Buffer.compare(fileAt(w.bare, second!.sha, 'skills/notes/logo.png'), Buffer.from([...bytes, 0x00, 0x01]))).toBe(0);
    expect(out(root, '--git-dir', w.bare, 'ls-tree', 'main', 'tools/run.sh').split(' ')[0]).toBe('100755');
  });
});
