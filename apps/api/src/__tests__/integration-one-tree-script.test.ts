/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the batch of
 * `config-volume-import.ts --one-tree` (One Tree Plan P5). A dry run counts
 * and refuses without a write; a run switches; a second run finds nothing to
 * do; no output line holds a path or file text. The script itself, as a
 * process, on what needs no storage: its usage errors and a refusal.
 */
import { describe, expect, test } from 'bun:test';
import { runOneTreeBatch, type OneTreeBatchOptions } from '../scripts/one-tree-batch';
import { driveFiles, flagsOf, folderWorkspace, installOneTreeSuite } from './helpers/one-tree-switch';
import { workspace } from './helpers/config-import';

installOneTreeSuite('integration-one-tree-script');

async function batch(ids: string[], opts: Partial<OneTreeBatchOptions> = {}) {
  const lines: string[] = [];
  const records: Array<Record<string, any>> = [];
  const failures = await runOneTreeBatch(ids, {
    dryRun: false, acceptLeftOut: false, maxFailures: Infinity, concurrency: 1, done: new Set(),
    print: (line) => void lines.push(line),
    record: async (entry) => void records.push(entry),
    ...opts,
  });
  return { failures, out: lines.join('\n'), records };
}

describe('config-volume-import --one-tree', () => {
  test('a dry run counts and names collisions, and writes nothing; a run switches; a second run finds it done', async () => {
    const good = await folderWorkspace({ 'Apps/site/private-name.html': 'secret text\n', 'Memory/notes.md': 'secret text\n' });
    const bad = await folderWorkspace({ 'Apps/site/private-name.html': 'one\n', 'apps/site/private-name.html': 'two\n' });
    const ids = [good.projectId, bad.projectId];

    const dry = await batch(ids, { dryRun: true });
    expect(dry.failures).toBe(1);
    expect(dry.out).toMatch(new RegExp(`${good.projectId}  would_move  config 1 \\(12 bytes\\)  memory 1 \\(12 bytes\\)  same 0  collisions 0  left_out 0`));
    expect(dry.out).toMatch(new RegExp(`${bad.projectId}  refused  one_tree_path_collision 1  `));
    expect(dry.records.find((r) => r.project_id === bad.projectId)).toMatchObject({ step: 'one_tree', dry_run: true, state: 'refused', collisions: ['apps/site/private-name.html'] });
    expect((await flagsOf(good.projectId)).config_one_tree).toBeUndefined();
    expect(driveFiles(good, '/Memory')).toEqual({});

    const run = await batch(ids);
    expect(run.failures).toBe(1);
    expect(run.records.map((r) => [r.project_id, r.state, r.code])).toEqual([[good.projectId, 'moved', null], [bad.projectId, 'refused', 'one_tree_path_collision']]);
    expect((await flagsOf(good.projectId)).config_one_tree).toBe(true);
    expect((await flagsOf(bad.projectId)).config_one_tree).toBeUndefined();
    expect((await batch([good.projectId])).records[0]).toMatchObject({ state: 'already_moved' });
    for (const text of ['private-name', 'secret text', '/Project', '/Memory']) expect(dry.out + run.out).not.toContain(text);
  });

  test('as a process: usage errors exit 2, and a workspace that is not ready is refused without a write', async () => {
    const plain = await workspace('one-tree-script-plain', { 'kortix.yaml': 'kortix_version: 3\n' });
    const script = async (...args: string[]) => {
      const run = Bun.spawn(['bun', '--no-env-file', 'run', 'src/scripts/config-volume-import.ts', ...args], { cwd: new URL('../..', import.meta.url).pathname, env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
      return { stdout: await new Response(run.stdout).text(), code: await run.exited };
    };
    const [both, accept, refused] = await Promise.all([
      script('--one-tree', '--project-folder', plain.projectId),
      script('--accept-left-out', plain.projectId),
      script('--one-tree', '--dry-run', plain.projectId),
    ]);
    expect([both.code, accept.code, refused.code]).toEqual([2, 2, 1]);
    expect(refused.stdout).toContain(`${plain.projectId}  refused  one_tree_not_ready`);
  });
});
