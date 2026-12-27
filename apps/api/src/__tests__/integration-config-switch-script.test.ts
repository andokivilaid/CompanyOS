/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): `config-volume-import.ts --switch`. A dry run answers what the
 * run then does, for workspaces that differ in what stops a switch, and
 * writes nothing: no row, no storage call. One workspace per reason.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const { installOneTreeSuite, CONFIG } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, isOn, OTHER } = await import('./helpers/config-switch');
const { batch, commitLink, dryThenReal, inFiles } = await import('./helpers/config-switch-batch');
const { folderFiles } = await import('./helpers/repo-sync');

installOneTreeSuite('integration-config-switch-script');

const ALL = { ...CONFIG, ...OTHER };
const codesOf = (record: Record<string, any>) => record.refusals.map((r: { code: string }) => r.code);

/** `Memory/` beside `memory/`, in the commit alone: the test's own disk may hold only one of them. */
async function colliding(): Promise<Awaited<ReturnType<typeof gitWorkspace>>> {
  const ws = await gitWorkspace(ALL);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@kortix.invalid', ...args], { cwd: join(ws.repo.root, 'seed') }).toString().trim();
  git('update-index', '--add', '--cacheinfo', `100644,${git('rev-parse', 'HEAD:README.md')},Memory/private-name.md`);
  git('commit', '--quiet', '-m', 'collision');
  git('push', '--quiet', 'origin', 'HEAD:refs/heads/main');
  return ws;
}

describe('--switch: the dry run answers what the run does', () => {
  test('a clean workspace switches, with every file', async () => {
    const ws = await gitWorkspace(ALL);
    const done = await dryThenReal(ws);
    expect(done).toMatchObject({ state: 'switched', step: 'switch', project_folder: { files: 5 }, agents: 3, github_sync: 'off' });
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
    expect(await isOn(ws.projectId)).toBe(true);
    expect((await batch([ws.projectId])).records[0]).toMatchObject({ state: 'already_switched' });
  });

  test('more files than one request takes: the script has no such bound', async () => {
    const many = Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`skills/s${i}/SKILL.md`, `---\nname: s${i}\ndescription: synthetic\n---\n`]));
    expect((await dryThenReal(await gitWorkspace({ ...ALL, ...many }))).state).toBe('switched');
  }, 60_000);

  test('no manifest', async () => {
    const refused = await dryThenReal(await gitWorkspace(OTHER));
    expect(refused.state).toBe('refused');
  });

  test('an agent whose file declares another one', async () => {
    const files = { ...ALL, 'agents/writer.yaml': CONFIG['agents/writer.yaml']!.replace('  writer:', '  somebody:'), 'kortix.yaml': CONFIG['kortix.yaml']!.replace('writer', 'somebody') };
    expect(codesOf(await dryThenReal(await gitWorkspace(files)))).toEqual(['agent_file_invalid']);
  });

  test('a config file under memory/', async () => {
    const files = { ...ALL, 'kortix.yaml': `${CONFIG['kortix.yaml']}skills:\n  notes: memory/skills/notes\n`, 'memory/skills/notes/SKILL.md': '---\nname: notes\ndescription: synthetic\n---\n' };
    expect(codesOf(await dryThenReal(await gitWorkspace(files)))).toContain('config_import_content_conflict');
  });

  test('two paths that would be one in Files', async () => {
    expect(codesOf(await dryThenReal(await colliding()))).toEqual(['project_folder_collision']);
  });

  test('a file Files cannot hold: refused, and accepted on request', async () => {
    const ws = await gitWorkspace(ALL);
    commitLink(ws, 'docs/link.md', '../../outside.md');
    const refused = await dryThenReal(ws);
    expect(refused.refusals).toMatchObject([{ code: 'config_switch_files_left_out', count: 1, paths: ['docs/link.md'] }]);
    expect(await dryThenReal(ws, { acceptLeftOut: true })).toMatchObject({ state: 'switched', left_out: [{ path: 'docs/link.md' }] });
  });

  test("a person's file in /Project, and a folder with a reserved name: both at once", async () => {
    const ws = await gitWorkspace(ALL);
    await inFiles(ws, { '/Project/mine.md': 'mine\n', '/Config/mine.md': 'mine\n' });
    expect(codesOf(await dryThenReal(ws))).toEqual(['project_folder_taken', 'files_reserved_name_taken']);
    expect(await isOn(ws.projectId)).toBe(false);
  });

  test('no output line holds a path or file text', async () => {
    const ws = await gitWorkspace({ ...ALL, 'docs/private-name.md': 'secret text\n' });
    const bad = await colliding();
    const run = await batch([ws.projectId, bad.projectId]);
    expect(run.failures).toBe(1);
    for (const text of ['private-name', 'secret text', '/Project']) expect(run.out).not.toContain(text);
    expect(run.out).toContain('codes: project_folder_collision 1');
  });
});
