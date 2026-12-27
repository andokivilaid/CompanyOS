/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): `config-volume-import.ts --switch` on a workspace that is not a
 * plain first switch, dry run beside run (one whose files are missing, one
 * that was on before, one with no repository), and `--off` as a batch.
 */
import { describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { projects } from '@kortix/db';

const { CONFIG, installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, isOn, writeConfigVolume } = await import('./helpers/config-switch');
const { batch, dryThenReal } = await import('./helpers/config-switch-batch');
const { branchFiles, editFolder, folderFiles } = await import('./helpers/repo-sync');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { runConfigOffBatch } = await import('../scripts/config-switch-batch');
const { db } = await import('../shared/db');

installOneTreeSuite('integration-config-switch-script-again');

async function off(ids: string[], leaveBehind = false) {
  const records: Array<Record<string, any>> = [];
  const failures = await runConfigOffBatch(ids, { leaveBehind, maxFailures: Infinity, concurrency: 1, done: new Set(), print: () => undefined, record: async (entry) => void records.push(entry) });
  return { failures, record: records[0]! };
}

describe('--switch: the dry run answers what the run does', () => {
  test('on without its files: healed', async () => {
    const ws = await gitWorkspace();
    await importWorkspaceConfigFromGit(ws.projectId);
    await db.update(projects).set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental,config_volume}', 'true')` }).where(eq(projects.projectId, ws.projectId));
    expect((await dryThenReal(ws)).state).toBe('healed');
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
  });

  test("on and off before, and a person changed a file in /Project since: refused, until it is as git has it", async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    await writeConfigVolume(ws.projectId, false);
    await editFolder(ws.projectId, 'docs/guide.md', '# Mine\n');
    expect(await dryThenReal(ws)).toMatchObject({ state: 'refused', refusals: [{ code: 'config_switch_folder_conflict', count: 1 }] });
    expect((await folderFiles(ws.projectId))['docs/guide.md']).toBe('# Mine\n');
    await editFolder(ws.projectId, 'docs/guide.md', IN_PROJECT['docs/guide.md']!);
    expect((await dryThenReal(ws)).state).toBe('switched');
  });

  test('no repository and no config: there is nothing to switch', async () => {
    const ws = await gitWorkspace();
    await db.update(projects).set({ repoUrl: '' }).where(eq(projects.projectId, ws.projectId));
    expect((await dryThenReal(ws)).refusals).toMatchObject([{ code: 'agent_split_no_volume_head' }]);
  });

  test('an id of no workspace', async () => {
    expect((await batch([crypto.randomUUID()])).records[0]).toMatchObject({ state: 'refused', code: 'project_not_found' });
  });
});

describe('--off', () => {
  test('git gets the changes, and a second run has nothing to do', async () => {
    const ws = await gitWorkspace();
    await batch([ws.projectId]);
    await editFolder(ws.projectId, 'docs/guide.md', '# Guide, edited\n');
    expect((await off([ws.projectId])).record).toMatchObject({ step: 'off', state: 'switched_off', not_in_git: [] });
    expect(branchFiles(ws.repo)['docs/guide.md']).toBe('# Guide, edited\n');
    expect((await off([ws.projectId])).record).toMatchObject({ state: 'already_off' });
  });

  test('a change git does not take: refused, still on; --leave-behind goes off and names it', async () => {
    const ws = await gitWorkspace({ ...CONFIG, 'README.md': '# Synthetic\n' });
    await batch([ws.projectId]);
    await editFolder(ws.projectId, 'memory/lost.md', '# Lost\n');
    const refused = await off([ws.projectId]);
    expect(refused).toMatchObject({ failures: 1, record: { state: 'refused', code: 'config_off_not_in_git' } });
    expect(await isOn(ws.projectId)).toBe(true);
    const left = await off([ws.projectId], true);
    expect(left).toMatchObject({ failures: 0, record: { state: 'switched_off' } });
    expect(left.record.not_in_git.map((f: { path: string }) => f.path)).toEqual(['/Project/memory/lost.md']);
  });
});
