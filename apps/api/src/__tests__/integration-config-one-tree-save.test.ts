/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the one config
 * write path, `applyConfigChange`, with the flag `config_one_tree` (One Tree
 * Plan P1): every repository path but `memory/` saves on the config volume,
 * and config may name a tree file. Off, the split stays: a path that is no
 * config path, and `apps/<slug>/`, answer 400 `config_path_invalid`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { applyConfigChange } = await import('../projects/config-source/apply-change');
const { resetConfigSourceWarnings } = await import('../projects/config-source');
const triggers = await import('../projects/lib/config-convergence-triggers');
const { loadProjectRow } = await import('../projects/lib/project-access');
type Actor = import('../iam/actor').Actor;

const fake = fakePlatinum();
const notify = spyOn(triggers, 'notifyConfigVersionSaved').mockImplementation(() => undefined);
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-one-tree-save');
  fake.install();
});
afterAll(() => {
  fake.uninstall();
  notify.mockRestore();
});

const V1 = `vc_${'1'.padStart(26, '0')}`;
const NOW = new Date(Date.UTC(2026, 11, 23));
const MANIFEST = ['default_agent: worker', 'agents:', '  worker:', '    tools: "*"', '    connectors: []', '    secrets: []', ''].join('\n');
let labels = 0;

async function workspace(flags: Record<string, boolean>) {
  const label = `onetree-${++labels}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, { [V1]: { 'kortix.yaml': MANIFEST, 'agents/worker.md': 'Worker.\n' } });
  await db.update(projects).set({ metadata: { experimental: { config_volume: true, ...flags } } }).where(eq(projects.projectId, projectId));
  resetConfigSourceWarnings();
  const project = (await loadProjectRow(projectId))!;
  const writers = await seedConfigWriters(projectId, project.accountId, label);
  return { projectId, project, volumeId: cv.volume.name, ...writers };
}
type W = Awaited<ReturnType<typeof workspace>>;
const change = (files: Record<string, string>) => ({ files: Object.entries(files).map(([path, content]) => ({ path, content })), removes: [], base: V1, message: 'synthetic change' });
const apply = (w: W, actor: Actor, c: ReturnType<typeof change>) => applyConfigChange(actor, w.project, c, { now: NOW });
const head = (w: W) => [...fake.volumes.get(w.volumeId)!.values()].at(-1)!;
const text = (bytes: string | Uint8Array | undefined) => (bytes === undefined ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
const ONE_TREE = { path_access: true, config_one_tree: true };

describe('config_one_tree on', () => {
  test('the owner saves app source, a script and a root file in one version; each reads back at the head', async () => {
    const w = await workspace(ONE_TREE);
    const saved = await apply(w, w.owner, change({ 'apps/site/index.ts': 'export {};\n', 'scripts/sync.py': 'print(1)\n', 'README.md': '# Synthetic\n' }));
    expect(saved).toMatchObject({ status: 'applied', noop: false });
    const files = head(w);
    expect([text(files.get('apps/site/index.ts')), text(files.get('scripts/sync.py')), text(files.get('README.md'))]).toEqual(['export {};\n', 'print(1)\n', '# Synthetic\n']);
  });

  test('memory/ is still refused: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await workspace(ONE_TREE);
    const before = fake.volumes.get(w.volumeId)!.size;
    expect(await apply(w, w.owner, change({ 'memory/today.md': 'Content.\n', 'scripts/x.sh': 'echo\n' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['memory/today.md'] });
    expect(fake.volumes.get(w.volumeId)!.size).toBe(before);
  });

  test('config may name a tree file: an agent prompt_file under apps/ saves (it is no content any more)', async () => {
    const w = await workspace(ONE_TREE);
    const manifest = MANIFEST.replace('    tools: "*"', '    tools: "*"\n    prompt_file: apps/site/PROMPT.md');
    const saved = await apply(w, w.owner, change({ 'kortix.yaml': manifest, 'apps/site/PROMPT.md': 'Site agent.\n' }));
    expect(saved).toMatchObject({ status: 'applied' });
  });
});

describe('config_one_tree off: the split stays', () => {
  test('app source and a path no config reader reads answer 400 config_path_invalid naming them', async () => {
    const w = await workspace({});
    expect(await apply(w, w.owner, change({ 'apps/site/index.ts': 'export {};\n' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['apps/site/index.ts'] });
    expect(await apply(w, w.owner, change({ 'scripts/sync.py': 'print(1)\n' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['scripts/sync.py'] });
  });
});
