/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the config
 * release with the flag `config_one_tree` (One Tree Plan P1). Every
 * repository file is on the config volume, but a release ships only what a
 * config reader reads (`isRuntimeConfigPath`): the agent's use set, and the
 * config files its view may read. A tree file the agent may read (app source,
 * a script) stays out, so editing one moves no release and reloads no session.
 * Every id, name and file is synthetic.
 */
import { beforeAll, describe, expect, test } from 'bun:test';

const helper = await import('./helpers/config-release-volume');
const { V, store, workspace } = helper;
helper.useVolumeReleaseFixture('integration-config-one-tree-release');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { agentDefaultLikeTheSwitch } = await import('./helpers/agent-default-like-the-switch');
const commits = await import('../projects/git/commits');
const { buildConfigRelease, CONFIG_RELEASE_FORMAT_V3 } = await import('../config-releases/builder');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { servedConfigVolumeHead } = await import('../projects/lib/config-volume-head');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { loadConfigView } = await import('../config-releases/view');

const MANIFEST = `default_agent: alpha
skills:
  research: skills/research
agents:
  alpha:
    primary: true
    description: Alpha agent.
    prompt: You are alpha.
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [research]
`;
const CONFIG = {
  'kortix.yaml': MANIFEST,
  'AGENTS.md': '# Rules\n',
  'skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nResearch.\n',
  'prompts/private.md': 'PRIVATE-MARKER\n',
};
const TREE_1 = { 'apps/site/index.ts': 'export const v = 1;\n', 'scripts/sync.py': 'print(1)\n', 'README.md': '# One\n' };
const TREE_2 = { 'apps/site/index.ts': 'export const v = 2;\n', 'scripts/sync.py': 'print(2)\n', 'README.md': '# Two\n' };
const TREE_PATHS = Object.keys(TREE_1);
const seeded = { path_access_seed: { version: V(1), at: '2026-12-23T00:00:00.000Z' } };
const ONE_TREE = { experimental: { config_volume: true, path_access: true, config_one_tree: true }, ...seeded };
const VIEW_ONLY = { experimental: { config_volume: true, path_access: true }, ...seeded };

beforeAll(async () => {
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});

/** A view-mode workspace at version 1 holding `files`, with `metadata`; `alpha` may read the whole tree (`/Config` at read). */
async function setUp(label: string, files: Record<string, string>, metadata: Record<string, unknown>) {
  const w = await workspace(label, true, { [V(1)]: files });
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, w.projectId));
  const accountId = row!.accountId;
  const person = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${person}::uuid, ${`onetree-${person.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: person, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId: w.projectId, userId: person, projectRole: 'member' }]);
  const alpha = await agentDefaultLikeTheSwitch(await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: 'alpha' }));
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${accountId}, 'service_account', ${alpha}, r.role_id, 'project', ${w.projectId}, 'config', '/Config', 'manual'
      from kortix.roles r where r.account_id is null and r.key = 'folder-reader'`);
  return { ...w, project: { ...w.project, metadata }, person };
}
type W = Awaited<ReturnType<typeof setUp>>;

function viewDesired(w: W) {
  return resolveDesiredRelease(
    { project: w.project, baseRef: 'main', sessionAgent: 'alpha', sessionOwner: w.person, repositoryAccess: true, format: CONFIG_RELEASE_FORMAT_V3, recordAssignment: false },
    {
      ledger: new MemoryConfigReleaseLedger(),
      build: (p, commit, variant, options) => buildConfigRelease(p, commit, variant, { ...options, store }),
      resolveBase: commits.resolveCommitSha,
      readBase: commits.readMirrorCommitSha,
      checkBase: commits.resolveCommitSha,
      loadRoster: loadAgentRosterAtCommit,
      volumeHead: servedConfigVolumeHead,
      loadView: loadConfigView,
    },
  );
}
const paths = (files: ReadonlyArray<readonly [string, string, string]> | null | undefined) => (files ?? []).map(([path]) => path);

describe('config_one_tree: a release ships runtime config only', () => {
  test('the agent may read every tree file, and the release holds none of them; its config files are there', async () => {
    const w = await setUp('ot-release-a', { ...CONFIG, ...TREE_1 }, ONE_TREE);
    const view = await loadConfigView(w.project, 'view:alpha', w.person);
    expect(TREE_PATHS.filter((p) => !view!.readable(p))).toEqual([]);
    const shipped = paths((await viewDesired(w)).descriptor.files);
    expect(shipped.filter((p) => TREE_PATHS.includes(p))).toEqual([]);
    expect(shipped).toEqual(expect.arrayContaining(['AGENTS.md', 'skills/research/SKILL.md', 'prompts/private.md']));
  });

  test('two versions that differ only in tree files have the same release: an app edit reloads no session', async () => {
    const a = await setUp('ot-release-b1', { ...CONFIG, ...TREE_1 }, ONE_TREE);
    const b = await setUp('ot-release-b2', { ...CONFIG, ...TREE_2 }, ONE_TREE);
    const [da, db2] = [await viewDesired(a), await viewDesired(b)];
    expect(da.descriptor.config_tree_id).toBeTruthy();
    expect(db2.descriptor.config_tree_id).toBe(da.descriptor.config_tree_id);
  });
});

describe('config_one_tree off: the view release is unchanged', () => {
  test('a version with the same config files ships the same files as with the flag on', async () => {
    const off = await setUp('ot-release-off', CONFIG, VIEW_ONLY);
    const on = await setUp('ot-release-on', { ...CONFIG, ...TREE_1 }, ONE_TREE);
    expect(paths((await viewDesired(on)).descriptor.files)).toEqual(paths((await viewDesired(off)).descriptor.files));
  });
});
