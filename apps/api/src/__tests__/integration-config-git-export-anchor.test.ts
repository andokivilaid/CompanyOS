/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): what the config git export (Config
 * Volume Plan P7.1) counts as exported, and when it pushes nothing.
 *
 * - The anchor is the newest export commit on the first-parent line, by the
 *   export's author: a person's commit or a merged side branch that copies a
 *   trailer never moves it.
 * - A trailer naming a version the volume does not list: the head alone is
 *   exported, as one whole tree. With nothing to export (the volume holds
 *   only its creation commit), the run is `ok`, pushes nothing and lists no
 *   version.
 * - A push that reports a failure but landed: `ok`, and no second commit.
 *
 * The workspace validator: `integration-config-git-export-validator.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, THREE, at, fake, fileAt, filesAt, git, install, log, out, rawPush, remoteHook, remove, root, setHead, statusOf, tipOf, trailerOf, v, workspace } =
  await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-anchor');
  install();
});
afterAll(remove);

/** The trailers of `ref`'s newest `n` commits, newest first. */
const trailers = (bare: string, n: number) => log(bare, 'main', n).map((c) => trailerOf(c.body) ?? null);

describe('the config git export anchor', () => {
  test("a person's commit and a merged side branch that copy a trailer never move the anchor", async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(at(0));

    // A person's commit quoting an old export trailer.
    const quoted = rawPush(w.bare, {}, `Revert an old config change\n\nKortix-Config-Version: ${v(1)}`);
    const v4 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v4);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main~1')).toBe(quoted);

    // A side branch with a copy of an export commit (same author and trailer), merged by a person.
    const work = join(root, `${w.projectId}-side`);
    git(root, 'clone', '-q', w.bare, work);
    git(work, 'checkout', '-q', '-b', 'side', 'HEAD~3');
    // Committed an hour later than anything else: newest by date, so only the first-parent walk skips it.
    execFileSync('git', ['-c', 'user.name=Kortix', '-c', 'user.email=noreply@kortix.ai', 'commit', '-q', '--allow-empty', '-m', `Config version ${v(1)}\n\nKortix-Config-Version: ${v(1)}`], {
      cwd: work,
      stdio: 'pipe',
      env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + 3_600_000).toISOString(), GIT_AUTHOR_DATE: new Date(Date.now() + 3_600_000).toISOString() },
    });
    git(work, 'checkout', '-q', 'main');
    git(work, 'merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
    git(work, 'push', '-q', 'origin', 'main');
    const merge = out(work, 'rev-parse', 'HEAD');
    const v5 = fake.land(w.volumeId, { 'prompts/b.md': 'B.\n' });
    await setHead(w.projectId, v5);
    await runConfigGitExportTick(at(2));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v5);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main~1')).toBe(merge);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v5 });
  });

  test('a trailer naming a version the volume does not list: the head alone, as one whole tree', async () => {
    const w = await workspace([{}, BASE, { ...BASE, 'prompts/a.md': 'A.\n' }, { ...BASE, 'prompts/a.md': 'A2.\n' }, { ...BASE, 'prompts/b.md': 'B.\n' }]);
    const unknown = `vc_${'Z'.repeat(26)}`;
    const before = rawPush(w.bare, {}, `Config version ${unknown}\n\nKortix-Config-Version: ${unknown}`, 'noreply@kortix.ai');

    await runConfigGitExportTick(at(0));

    expect(trailers(w.bare, 1)).toEqual([v(4)]);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main~1')).toBe(before);
    expect(fileAt(w.bare, 'main', 'prompts/b.md').toString()).toBe('B.\n');
    expect(filesAt(w.bare, 'main')).not.toContain('prompts/a.md');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(4) });
  });

  test('a trailer naming a version the volume does not list, with nothing to export: ok, nothing pushed, no version listed', async () => {
    // The volume holds only its creation commit; the branch came from another workspace.
    const w = await workspace([{}]);
    const unknown = `vc_${'Z'.repeat(26)}`;
    const tip = rawPush(w.bare, {}, `Config version ${unknown}\n\nKortix-Config-Version: ${unknown}`, 'noreply@kortix.ai');
    const seen = fake.reads.length;

    await runConfigGitExportTick(at(10));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastErrorCode: null, lastVersionId: v(0), failedHeadVersionId: null });
    expect(tipOf(w.bare)).toBe(tip);
    expect(fake.reads.slice(seen).filter((r) => r.route === 'list')).toEqual([]);
  });

  test('a push that reports a failure but landed: ok, and no second commit at the next tick', async () => {
    const w = await workspace(THREE);
    // The remote takes the commits, then answers a refusal (a lost answer).
    const hook = remoteHook(
      w.bare,
      [
        'read old new ref',
        'cp -R "$GIT_QUARANTINE_PATH"/. objects/',
        'env -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git update-ref "$ref" "$new"',
        'exit 1',
        '',
      ].join('\n'),
    );
    await runConfigGitExportTick(at(0));
    const landed = tipOf(w.bare);
    expect(trailers(w.bare, 3)).toEqual([v(3), v(2), v(1)]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: landed, attempts: 0 });

    rmSync(hook);
    await runConfigGitExportTick(at(1));
    expect(tipOf(w.bare)).toBe(landed);
  });
});
