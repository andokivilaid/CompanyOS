/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the rule of the config git export
 * (Config Volume Plan P7.1). It never removes or replaces a branch path that
 * the volume never held.
 *
 * - A removed folder removes only the files under it that the volume held: a
 *   file a git push added there stays.
 * - A file of the version where the branch holds a folder: the write is left
 *   out (`path_skipped`; the log names how many, never which), and the
 *   folder's files stay. A write is over a branch folder only at that
 *   folder's own path, never at a path its name starts with.
 * - A folder of the version where the branch holds a file, a symlink or a
 *   gitlink the volume never held: the writes under it are left out the same
 *   way, and the branch entry stays. A write is under that entry only below
 *   the entry's own path. A file the volume held there is replaced by the
 *   folder.
 * - A whole tree removes a file or a symlink at a path the volume held and
 *   the version lacks, never a gitlink there.
 * - The path index counts only the versions up to the one exported: a branch
 *   file that only a newer version writes stays in the older version's
 *   commit.
 * - The writer's own check refuses a removal the volume never held, also
 *   when its caller names one (`git_failed`): no export input reaches it,
 *   so the test calls the writer directly.
 * - `manifest_path` never chooses a removal: its stem's `.yml` and `.toml`
 *   siblings in git stay on every export mode.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { logger } = await import('../lib/logger');
const { projectsView } = await import('../workspaces/rows');
const { withProjectGitAuth } = await import('../projects/lib/git');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { exportMessage, runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { buildExportCommit, openExportTarget } = await import('../projects/config-git-export/writer');
const { BASE, MANIFEST, T0, at, fake, fileAt, filesAt, install, log, out, rawPush, remove, retireAll, root, setHead, statusOf, tipOf, trailerOf, v, workspace } =
  await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-rule');
  install();
});
afterAll(remove);

const IMPORT = { kind: 'system', id: null, label: 'Import' } as const;
/** The commit a push made with an export trailer the volume does not list: the next export has no anchor. */
const NO_ANCHOR = `Config version vc_${'Z'.repeat(26)}\n\nKortix-Config-Version: vc_${'Z'.repeat(26)}`;
/** The log line of left-out writes: a count, never a path. */
const leftOut = (projectId: string, n: number) =>
  `[config-git-export] project ${projectId}: ${n} write(s) of this run would replace a folder, file, symlink or gitlink of the branch that the volume never held; left out`;

/** Run the tick at `minute`, and answer the info and warning lines the export logged. */
async function tickLogging(minute: number): Promise<string[]> {
  const lines: string[] = [];
  const spies = (['info', 'warn'] as const).map((level) => spyOn(logger, level).mockImplementation((message: unknown) => void lines.push(String(message))));
  try {
    await runConfigGitExportTick(at(minute));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

/**
 * A person's push of one tree entry by mode and object id onto the remote's
 * `main` (a symlink `120000`, a gitlink `160000`), made with git's plumbing
 * in a throwaway index.
 */
function pushEntry(bare: string, path: string, mode: '120000' | '160000', oid: string): void {
  const tip = tipOf(bare);
  const env = { ...process.env, GIT_INDEX_FILE: join(root, `index-${mode}-${tip}`) };
  const run = (...args: string[]) => execFileSync('git', ['--git-dir', bare, ...args], { env, stdio: 'pipe' }).toString().trim();
  run('read-tree', tip);
  run('update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`);
  const commit = run('-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', 'commit-tree', run('write-tree'), '-p', tip, '-m', 'a person adds a link');
  run('update-ref', 'refs/heads/main', commit, tip);
}

describe('the config git export never removes or replaces a branch path the volume never held', () => {
  test('a removed folder removes only what the volume held: a file a git push added under it stays', async () => {
    await retireAll();
    const w = await workspace([{}, { 'kortix.yaml': MANIFEST, 'agents/x.md': 'X\n' }], { gitFiles: { 'kortix.yaml': MANIFEST, 'agents/ci.yml': 'on: push\n' } });
    // The import saved version 1: the path index names every file it saved.
    await recordVersionPaths(w.projectId, v(1), ['kortix.yaml', 'agents/x.md'], IMPORT, 'Import', at(-60));
    await runConfigGitExportTick(at(0));
    expect(filesAt(w.bare, 'main')).toEqual(['agents/ci.yml', 'agents/x.md', 'kortix.yaml']);

    const gone = fake.land(w.volumeId, {}, ['agents/x.md']);
    // Platinum's answer: the folder is gone, named once.
    fake.diffs.set(gone, [{ status: 'deleted', path: 'agents', type: 'dir' }]);
    await recordVersionPaths(w.projectId, gone, ['agents/x.md'], IMPORT, 'Remove the agents folder', at(-30));
    await setHead(w.projectId, gone);
    await runConfigGitExportTick(at(1));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: gone, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(gone);
    expect(filesAt(w.bare, 'main')).toEqual(['agents/ci.yml', 'kortix.yaml']);
    expect(fileAt(w.bare, 'main', 'agents/ci.yml').toString()).toBe('on: push\n');
  });

  test("a file of the version where the branch holds a folder: the write is left out, the folder's 3 files stay, ok with path_skipped; the log names the count, never the path", async () => {
    await retireAll();
    const app = { 'apps/x/a.js': 'a\n', 'apps/x/b.js': 'b\n', 'apps/x/c.js': 'c\n' };
    const w = await workspace([{}, { ...BASE, 'apps/x': 'a file\n' }], { gitFiles: { ...BASE, ...app } });
    await recordVersionPaths(w.projectId, v(1), [...Object.keys(BASE), 'apps/x'], IMPORT, 'Import', at(-60));
    const lines = await tickLogging(0);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main')).toEqual(['agents/writer.md', 'apps/x/a.js', 'apps/x/b.js', 'apps/x/c.js', 'kortix.yaml']);
    for (const [path, content] of Object.entries(app)) expect(fileAt(w.bare, 'main', path).toString()).toBe(content);
    const mine = lines.filter((line) => line.includes(w.projectId));
    expect(mine).toContain(leftOut(w.projectId, 1));
    expect(mine.filter((line) => line.includes('apps/x'))).toEqual([]);
  });

  test("a write is over a branch folder only at that folder's own path: the file prompts/a is written next to the branch folder prompts/ab/, whose name starts with it", async () => {
    await retireAll();
    // The version holds the files prompts/a and prompts/ab; the branch holds the folder prompts/ab/ with a person's file.
    const w = await workspace([{}, { ...BASE, 'prompts/a': 'A\n', 'prompts/ab': 'AB\n' }], { gitFiles: { ...BASE, 'prompts/ab/x.md': 'a person wrote this\n' }, indexed: true });
    const lines = await tickLogging(0);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    expect(fileAt(w.bare, 'main', 'prompts/a').toString()).toBe('A\n');
    expect(fileAt(w.bare, 'main', 'prompts/ab/x.md').toString()).toBe('a person wrote this\n');
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('prompts/'))).toEqual(['prompts/a', 'prompts/ab/x.md']);
    expect(lines.filter((line) => line.includes(w.projectId))).toContain(leftOut(w.projectId, 1));
  });

  test('a folder of the version where the branch holds a file the volume never held: the writes under it, one and two levels deep, are left out, the file stays, ok with path_skipped; a file the volume held there is replaced by the folder; the file prompts/newer.md next to it is written', async () => {
    await retireAll();
    // v1 holds the file prompts/old; v2 turns it into a folder and adds the folder prompts/new (with a folder sub/ in it), where the branch
    // holds a person's file, and the file prompts/newer.md, whose name starts with that file's name.
    const w = await workspace(
      [{}, { ...BASE, 'prompts/old': 'held\n' }, { ...BASE, 'prompts/old/b.md': 'B\n', 'prompts/new/a.md': 'A\n', 'prompts/new/sub/a.md': 'A2\n', 'prompts/newer.md': 'N\n' }],
      { gitFiles: { ...BASE, 'prompts/new': 'a file a person pushed\n' }, indexed: true },
    );
    const lines = await tickLogging(0);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v(2), lastErrorCode: 'path_skipped' });
    expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([v(2), v(1)]);
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('prompts/'))).toEqual(['prompts/new', 'prompts/newer.md', 'prompts/old/b.md']);
    expect(fileAt(w.bare, 'main', 'prompts/new').toString()).toBe('a file a person pushed\n');
    expect(fileAt(w.bare, 'main', 'prompts/newer.md').toString()).toBe('N\n');
    expect(fileAt(w.bare, 'main', 'prompts/old/b.md').toString()).toBe('B\n');
    const mine = lines.filter((line) => line.includes(w.projectId));
    expect(mine).toContain(leftOut(w.projectId, 2));
    expect(mine.filter((line) => line.includes('prompts/'))).toEqual([]);
  });

  test.each([
    ['symlink', '120000', 'blob'],
    ['gitlink', '160000', 'commit'],
  ] as const)('a folder of the version where the branch holds a %s the volume never held: the write under it is left out, the entry stays, ok with path_skipped', async (_, mode, type) => {
    await retireAll();
    const w = await workspace([{}, { ...BASE, 'prompts/new/a.md': 'A\n' }], { gitFiles: BASE, indexed: true });
    // A symlink's object is its target's text; a gitlink names a commit of another repository.
    const oid = mode === '120000' ? execFileSync('git', ['--git-dir', w.bare, 'hash-object', '-w', '--stdin'], { input: '../agents/writer.md' }).toString().trim() : tipOf(w.bare);
    pushEntry(w.bare, 'prompts/new', mode, oid);
    const lines = await tickLogging(0);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(out(root, '--git-dir', w.bare, 'ls-tree', 'main', '--', 'prompts/new')).toBe(`${mode} ${type} ${oid}\tprompts/new`);
    expect(filesAt(w.bare, 'main')).not.toContain('prompts/new/a.md');
    expect(lines.filter((line) => line.includes(w.projectId))).toContain(leftOut(w.projectId, 1));
  });

  test('a whole tree removes a file and a symlink at paths the volume held and the version lacks, never a gitlink there', async () => {
    await retireAll();
    const w = await workspace([{}, BASE], { gitFiles: { ...BASE, 'prompts/old.md': 'held\n' } });
    const commit = tipOf(w.bare);
    pushEntry(w.bare, 'prompts/link', '120000', execFileSync('git', ['--git-dir', w.bare, 'hash-object', '-w', '--stdin'], { input: '../agents/writer.md' }).toString().trim());
    pushEntry(w.bare, 'prompts/sub', '160000', commit);
    // The import replaced all three paths: the path index names them for version 1, which holds none of them.
    await recordVersionPaths(w.projectId, v(1), ['prompts/old.md', 'prompts/link', 'prompts/sub'], IMPORT, 'Import', at(-60));
    await runConfigGitExportTick(at(0));

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(out(root, '--git-dir', w.bare, 'ls-tree', 'main', '--', 'prompts/')).toBe(`160000 commit ${commit}\tprompts/sub`);
  });

  test("the path index counts only the versions up to the one exported: a branch file that only a newer version writes stays in the older version's commit", async () => {
    await retireAll();
    // v1 (the first export, one whole tree) does not hold prompts/p.md; v2 writes it. The index names it for v2 only.
    const w = await workspace([{}, BASE, { ...BASE, 'prompts/p.md': 'from the volume\n' }], { gitFiles: { ...BASE, 'prompts/p.md': 'a person wrote this\n' }, indexed: true });
    await runConfigGitExportTick(at(0));

    const [newest, older] = log(w.bare, 'main', 2);
    expect([trailerOf(newest!.body), trailerOf(older!.body)]).toEqual([v(2), v(1)]);
    expect(fileAt(w.bare, older!.sha, 'prompts/p.md').toString()).toBe('a person wrote this\n');
    expect(fileAt(w.bare, newest!.sha, 'prompts/p.md').toString()).toBe('from the volume\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(2), lastErrorCode: null });
  });

  test("the writer's check refuses a removal the volume never held, also when its caller names one: git_failed; the same removal of a held path builds", async () => {
    await retireAll();
    const w = await workspace([{}, BASE]);
    const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, w.projectId));
    const target = await openExportTarget(await withProjectGitAuth(project!), 'main');
    const removal = (held: string[]) => ({
      versionId: v(1),
      writes: [],
      deletes: ['notes/plan.txt'],
      held: new Set(held),
      authorName: 'Kortix',
      authoredAt: T0.toISOString(),
      message: exportMessage(v(1), { kind: 'system', id: null, label: 'Kortix' }, 'Remove the plan'),
    });

    await expect(buildExportCommit(target, target.parent, removal([]))).rejects.toMatchObject({ name: 'ConfigExportError', code: 'git_failed' });
    // The same removal of a path the volume held builds a commit without it.
    const built = await buildExportCommit(target, target.parent, removal(['notes/plan.txt']));
    expect(out(target.repoPath, 'ls-tree', '-r', '--name-only', built.sha).split('\n')).not.toContain('notes/plan.txt');
    expect(out(target.repoPath, 'ls-tree', '-r', '--name-only', target.parent!).split('\n')).toContain('notes/plan.txt');
  });

  test("manifest_path never chooses a removal: its stem's .yml and .toml siblings, only in git, stay on every export mode", async () => {
    await retireAll();
    const siblings = { 'ci/deploy.yml': 'on: push\n', 'ci/deploy.toml': '[deploy]\nregion = "eu"\n' };
    const w = await workspace([{}, BASE], { manifestPath: 'ci/deploy.yaml', gitFiles: { ...BASE, ...siblings } });
    await recordVersionPaths(w.projectId, v(1), Object.keys(BASE), IMPORT, 'Import', at(-60));
    const keeps = (yml: string) => {
      expect(fileAt(w.bare, 'main', 'ci/deploy.yml').toString()).toBe(yml);
      expect(fileAt(w.bare, 'main', 'ci/deploy.toml').toString()).toBe(siblings['ci/deploy.toml']);
    };
    /** Export `version` at `minute`; answers whether the run listed it whole. */
    const exportAt = async (version: string, minute: number) => {
      await setHead(w.projectId, version);
      const seen = fake.reads.length;
      await runConfigGitExportTick(at(minute));
      expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(version);
      return fake.reads.slice(seen).some((r) => r.route === 'list' && r.at === version);
    };

    // The first export: one whole tree.
    expect(await exportAt(v(1), 0)).toBe(true);
    keeps('on: push\n');
    // A version exported from its changed paths.
    const edit = fake.land(w.volumeId, { 'agents/writer.md': 'You write well.\n' });
    expect(await exportAt(edit, 1)).toBe(false);
    keeps('on: push\n');
    // A push changed a manifest name of manifest_path (the branch's config drifted): the next version is a whole tree.
    rawPush(w.bare, { 'ci/deploy.yml': 'on: [push]\n' });
    const drift = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    expect(await exportAt(drift, 2)).toBe(true);
    keeps('on: [push]\n');
    // A trailer naming a version the volume does not list: the head alone, as one whole tree.
    rawPush(w.bare, {}, NO_ANCHOR, 'noreply@kortix.ai');
    const gap = fake.land(w.volumeId, { 'prompts/bye.md': 'Bye.\n' });
    expect(await exportAt(gap, 3)).toBe(true);
    keeps('on: [push]\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: gap, lastErrorCode: null });
  });
});
