/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): which paths the config git export
 * (Config Volume Plan P7.1) may touch at all.
 *
 * - A removal needs the volume to have held the path (the path index), never
 *   the workspace's `manifest_path`: a git file the setting points at stays;
 *   a referenced file outside the fixed folders that the volume dropped goes.
 * - App source and memory in the volume are never written or removed.
 * - A push that changed the branch's config after an export: the next export
 *   restores the version's config, with no force-push.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, THREE, at, fake, fileAt, filesAt, install, log, out, rawPush, remove, root, setHead, tipOf, trailerOf, v, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-scope');
  install();
});
afterAll(remove);

const IMPORT = { kind: 'system', id: null, label: 'Import' } as const;
/** The commit a person's push made with an export trailer the volume does not list: the next export has no anchor. */
const NO_ANCHOR = `Config version vc_${'Z'.repeat(26)}\n\nKortix-Config-Version: vc_${'Z'.repeat(26)}`;

describe('the config git export scope', () => {
  test("a removal needs the volume to have held the path: manifest_path never chooses one; a dropped file outside the fixed folders goes", async () => {
    const w = await workspace([{}, { ...BASE, 'prompts/writer.txt': 'Write.\n' }, BASE], {
      manifestPath: '.github/workflows/deploy.yml',
      gitFiles: { ...GIT_FILES, '.github/workflows/deploy.yaml': 'on: push\n', 'prompts/writer.txt': 'Write.\n' },
    });
    // The import saved version 1 (the path index names every file it saved).
    await recordVersionPaths(w.projectId, v(1), Object.keys({ ...BASE, 'prompts/writer.txt': '' }), IMPORT, 'Import', at(-60));
    // Git's history names a version the volume does not list: the head is exported alone, as a whole tree.
    rawPush(w.bare, {}, NO_ANCHOR, 'noreply@kortix.ai');

    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(2));
    const files = filesAt(w.bare, 'main');
    expect(files).toContain('.github/workflows/deploy.yaml');
    expect(files).toContain('workflows/old.yaml');
    expect(files).not.toContain('prompts/writer.txt');
  });

  test('app source and memory in the volume are never written or removed, on either export', async () => {
    const w = await workspace([{}, { ...BASE, 'memory/x.md': 'volume memory\n', 'apps/site/x.js': 'volume app\n' }], {
      gitFiles: { ...GIT_FILES, 'memory/x.md': 'git memory\n' },
    });
    // The volume once held the app's page (the path index says so): still not a path the export removes.
    await recordVersionPaths(w.projectId, v(1), ['kortix.yaml', 'agents/writer.md', 'memory/x.md', 'apps/site/x.js', 'apps/site/index.html'], IMPORT, 'Import', at(-60));
    await runConfigGitExportTick(at(0));
    const seedOf = (path: string) => out(root, '--git-dir', w.bare, 'rev-parse', `main~1:${path}`);
    expect(fileAt(w.bare, 'main', 'memory/x.md').toString()).toBe('git memory\n');
    expect(fileAt(w.bare, 'main', 'apps/site/index.html').toString()).toBe(GIT_FILES['apps/site/index.html']!);
    expect(filesAt(w.bare, 'main')).not.toContain('apps/site/x.js');
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main:memory/x.md')).toBe(seedOf('memory/x.md'));

    const edit = fake.land(w.volumeId, { 'memory/x.md': 'volume memory 2\n', 'apps/site/x.js': 'volume app 2\n' });
    const drop = fake.land(w.volumeId, {}, ['memory/x.md', 'apps/site/x.js']);
    await setHead(w.projectId, drop);
    await runConfigGitExportTick(at(1));
    expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([drop, edit]);
    expect(fileAt(w.bare, 'main', 'memory/x.md').toString()).toBe('git memory\n');
    expect(filesAt(w.bare, 'main')).toContain('apps/site/index.html');
    expect(filesAt(w.bare, 'main')).not.toContain('apps/site/x.js');
  });

  test('config_one_tree: app source and scripts on the volume are exported and removed with it; memory is never touched', async () => {
    const w = await workspace([{}, { ...BASE, 'memory/x.md': 'volume memory\n', 'apps/site/x.js': 'volume app\n', 'scripts/run.sh': 'echo 1\n' }], {
      gitFiles: { ...GIT_FILES, 'memory/x.md': 'git memory\n' },
    });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: true, config_one_tree: true }, git: { managed: true, provider: 'generic', auth: { method: 'none' } } } }).where(eq(projects.projectId, w.projectId));
    await recordVersionPaths(w.projectId, v(1), ['kortix.yaml', 'agents/writer.md', 'apps/site/x.js', 'scripts/run.sh'], IMPORT, 'Import', at(-60));
    await runConfigGitExportTick(at(0));
    expect(fileAt(w.bare, 'main', 'apps/site/x.js').toString()).toBe('volume app\n');
    expect(fileAt(w.bare, 'main', 'scripts/run.sh').toString()).toBe('echo 1\n');
    expect(fileAt(w.bare, 'main', 'memory/x.md').toString()).toBe('git memory\n');
    // A git file the volume never held stays.
    expect(filesAt(w.bare, 'main')).toContain('apps/site/index.html');

    const drop = fake.land(w.volumeId, {}, ['apps/site/x.js', 'memory/x.md']);
    await setHead(w.projectId, drop);
    await runConfigGitExportTick(at(1));
    expect(filesAt(w.bare, 'main')).not.toContain('apps/site/x.js');
    expect(fileAt(w.bare, 'main', 'memory/x.md').toString()).toBe('git memory\n');
  });

  test("a push that changed the branch's config after an export: the next export restores the version's config, never forced", async () => {
    const w = await workspace(THREE);
    // As the saves record them: version 1 added the skill, version 3 removed it.
    await recordVersionPaths(w.projectId, v(1), ['skills/notes/SKILL.md'], IMPORT, 'Add the notes skill', at(-30));
    await recordVersionPaths(w.projectId, v(3), ['skills/notes/SKILL.md'], IMPORT, 'Remove the notes skill', at(-10));
    await runConfigGitExportTick(at(0));
    const pushed = rawPush(w.bare, { 'agents/writer.md': 'Edited in git.\n', 'skills/notes/SKILL.md': '# Added in git\n' });

    const v4 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(1));

    const [latest] = log(w.bare, 'main', 1);
    expect(trailerOf(latest!.body)).toBe(v4);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main~1')).toBe(pushed);
    expect(fileAt(w.bare, 'main', 'agents/writer.md').toString()).toBe('You write well.\n');
    expect(fileAt(w.bare, 'main', 'prompts/hello.md').toString()).toBe('Hello.\n');
    // The skill the push added: version 1 held it, version 4 does not.
    expect(filesAt(w.bare, 'main')).not.toContain('skills/notes/SKILL.md');
    expect(tipOf(w.bare)).toBe(latest!.sha);
  });
});
