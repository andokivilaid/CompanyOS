/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): turning `config_volume` on copies the repository's other files to
 * `/Project` before the flag is written (projects/config-switch/). A refusal
 * leaves the flag off, a second try works, and a commit that lands meanwhile
 * is served.
 */
import { describe, expect, test } from 'bun:test';

const { installOneTreeSuite, CONFIG } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, isOn, OTHER, writeConfigVolume } = await import('./helpers/config-switch');
const { configFiles, folderFiles } = await import('./helpers/repo-sync');
const { platinum, refusalOf } = await import('./helpers/config-import');

installOneTreeSuite('integration-config-switch-folder');

describe('turning config_volume on', () => {
  test('copies every file that is not config to /Project', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    expect(await isOn(ws.projectId)).toBe(true);
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
    expect(Object.keys(await configFiles(ws.projectId))).toContain('agents/writer.yaml');
  });

  test('a refusal of the split leaves the flag off and writes nothing; the fixed repository switches', async () => {
    const broken = { ...CONFIG, ...OTHER, 'agents/writer.yaml': CONFIG['agents/writer.yaml']!.replace('  writer:', '  somebody:'), 'kortix.yaml': CONFIG['kortix.yaml']!.replace('writer', 'somebody') };
    const ws = await gitWorkspace(broken);
    platinum.requests = [];
    expect(await refusalOf(writeConfigVolume(ws.projectId, true))).toMatchObject({ code: 'agent_file_invalid' });
    expect(await isOn(ws.projectId)).toBe(false);
    expect(platinum.writes()).toEqual([]);
    await ws.repo.push({ 'agents/writer.yaml': CONFIG['agents/writer.yaml']!, 'kortix.yaml': CONFIG['kortix.yaml']!, 'docs/new.md': '# New\n' });
    await writeConfigVolume(ws.projectId, true);
    expect(await folderFiles(ws.projectId)).toEqual({ ...IN_PROJECT, 'docs/new.md': '# New\n' });
  });
});
