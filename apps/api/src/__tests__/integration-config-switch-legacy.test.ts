/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): `config_volume` turns on for a workspace whose manifest is in an
 * old format. The switch converts it in one version of its own
 * (projects/config-switch/convert.ts), a session gets what it got, and the
 * dry run says all of it before.
 */
import { describe, expect, test } from 'bun:test';

const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { gitWorkspace, isOn, OTHER } = await import('./helpers/config-switch');
const { batch, dryThenReal } = await import('./helpers/config-switch-batch');
const { pushRaw } = await import('./helpers/config-import');
const { configFiles } = await import('./helpers/repo-sync');
const { LEGACY_WORKSPACES, V2, V2_NAMED_FOLDER, whatSessionsGet } = await import('./helpers/legacy-config');
const { findConfigVolume } = await import('../projects/config-volume');
const { listVolumeCommits } = await import('../drives/volumes');

installOneTreeSuite('integration-config-switch-legacy');

const codesOf = (record: Record<string, any>) => record.refusals.map((r: { code: string }) => r.code);
const messagesOf = async (projectId: string) => (await listVolumeCommits((await findConfigVolume(projectId))!.volume, 20)).map((commit) => commit.message).filter(Boolean);
const CONVERTED = 'Convert the config to the current format';

describe('--switch converts an old manifest', () => {
  for (const [name, files, from] of LEGACY_WORKSPACES) {
    test(`${name}: a session gets what it got, and the dry run named every file`, async () => {
      const ws = await gitWorkspace({ ...files, ...OTHER });
      const before = await whatSessionsGet(ws.projectId);
      const done = await dryThenReal(ws);
      expect(done).toMatchObject({ state: 'switched', refusals: [], converted_from: from });
      expect(done.converted.rewrites).toContain('kortix.yaml');
      expect(await whatSessionsGet(ws.projectId)).toEqual(before);
      const config = await configFiles(ws.projectId);
      for (const path of done.converted.deletes) expect(config).not.toHaveProperty([path]);
      expect(config['kortix.yaml']).not.toContain('kortix_version');
      // One version of its own, before the split.
      const messages = await messagesOf(ws.projectId);
      expect(messages.filter((message) => message === CONVERTED)).toHaveLength(1);
      expect(messages.indexOf(CONVERTED)).toBeGreaterThan(messages.findIndex((message) => message!.startsWith('Move each agent')));
    });
  }

  test('to one tree in the same run', async () => {
    const ws = await gitWorkspace({ ...V2, ...OTHER });
    const before = await whatSessionsGet(ws.projectId);
    expect(await dryThenReal(ws, { oneTree: true })).toMatchObject({ state: 'switched', converted_from: 2, one_tree: { left_out: [] } });
    expect(await isOn(ws.projectId, 'config_one_tree')).toBe(true);
    expect(await whatSessionsGet(ws.projectId)).toEqual(before);
  });

  test('the record names files and what has no place; the printed line has counts only', async () => {
    const ws = await gitWorkspace({ ...V2, ...OTHER });
    const { out, records } = await batch([ws.projectId], { dryRun: true });
    expect(records[0]!.converted).toEqual({
      rewrites: ['agents/lead.md', 'agents/reviewer.md', 'agents/scout.md', 'commands/weekly.md', 'kortix.yaml'],
      deletes: ['harnesses/opencode/agents/scout.md', 'harnesses/opencode/commands/weekly.md', 'harnesses/opencode/opencode.jsonc'],
      dropped: expect.arrayContaining([expect.stringContaining('share')]),
    });
    expect(out).toContain('converted_from 2  converted 8');
    for (const path of ['opencode', 'scout', 'weekly']) expect(out).not.toContain(path);
  });

  test('a prompt copy that nothing reads goes with the named folder', async () => {
    const ws = await gitWorkspace({ ...V2_NAMED_FOLDER, ...OTHER });
    expect((await dryThenReal(ws)).converted.deletes).toContain('assistant/config/agents/closed.md');
  });

  test('a workspace in the current format says nothing of a conversion', async () => {
    const ws = await gitWorkspace();
    expect(await dryThenReal(ws)).toMatchObject({ converted_from: null, converted: null });
    expect(await messagesOf(ws.projectId)).not.toContain(CONVERTED);
  });
});

describe('--switch of an old manifest: refusals', () => {
  test('what comes after the conversion is found before it', async () => {
    const files = { ...V2, ...OTHER, 'kortix.yaml': V2['kortix.yaml']!.replace('  retired:\n', '  Not A File:\n') };
    expect(codesOf(await dryThenReal(await gitWorkspace(files)))).toEqual(['config_switch_manifest_invalid']);
    const taken = { ...V2, ...OTHER, 'triggers/other.yaml': 'triggers: []\n' };
    expect(codesOf(await dryThenReal(await gitWorkspace(taken)))).toEqual(['agent_split_path_taken']);
  });

  test('a manifest with an error in it', async () => {
    const files = { ...V2, ...OTHER, 'kortix.yaml': V2['kortix.yaml']!.replace('cron: "0 0 3 * * *"', 'cron: never') };
    const refused = await dryThenReal(await gitWorkspace(files));
    expect(refused.refusals).toMatchObject([{ code: 'config_switch_manifest_invalid', count: 1, paths: ['triggers[0].cron'] }]);
  });

  test('a prompt that is a link: git reads the name of its target as the prompt', async () => {
    const ws = await gitWorkspace({ ...V2, ...OTHER });
    pushRaw(ws.repo, [['bash', '-c', 'mkdir -p prompts && mv agents/reviewer.md prompts/reviewer.md && ln -s ../prompts/reviewer.md agents/reviewer.md']]);
    expect(codesOf(await dryThenReal(ws))).toEqual(['config_import_symlink_unsupported']);
  });
});
