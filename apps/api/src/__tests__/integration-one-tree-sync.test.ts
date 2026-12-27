/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): a workspace that switches to one tree while GitHub sync is on
 * (One Tree Plan P6). The switch sends nothing: no commit, no deletion, no
 * second copy. After it `memory/` is `/Memory` and every other path is on the
 * config volume, both ways. What `/Project` kept from the repository (an
 * ignored file, one with a secret) still stays out of it, also in the one-way
 * export of a workspace without the sync.
 */
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { configGitExports } from '@kortix/db';
import { makeConfigExportDue, runConfigGitExportTick } from '../projects/config-git-export/export';
import { db } from '../shared/db';
import { putFakeFile, removeFakeFile } from './helpers/config-import';
import { driveFiles, folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { branchFiles, commitsSince, configFiles, conflictsOf, editFolder, heldOf, linkOf, saveConfig, settle, tick, tip } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-sync');

const REPO = {
  '.gitignore': '*.local\n',
  'README.md': '# Synthetic\n',
  'apps/site/index.html': '<h1>Site</h1>\n',
  'scripts/run.sh': 'echo 1\n',
  'memory/notes.md': '# Notes\n',
};
// Put together here, so no file of the repository holds one.
const SECRET = `aws_access_key_id = "${'AKIA'}${'Q7RZ3NPX5TLW8VKD'}"\n`;

/** A workspace in step with its repository, switched to one tree. */
async function synced(before?: (ws: OneTreeWorkspace) => Promise<void>) {
  const ws = await folderWorkspace({}, { repo: REPO, sync: true });
  await settle();
  await before?.(ws);
  const sha = tip(ws);
  const files = branchFiles(ws.repo);
  await switchOn(ws);
  return { ws, sha, files };
}

const memory = (ws: OneTreeWorkspace, path: string, text: string | null) =>
  text === null ? removeFakeFile(ws.volumeName, `/Memory/${path}`) : putFakeFile(ws.volumeName, `/Memory/${path}`, Buffer.from(text));

describe('a switch while GitHub sync is on', () => {
  test('sends nothing: no commit, no deletion, no second copy, and the next passes settle', async () => {
    const { ws, sha, files } = await synced();
    await settle();
    expect(commitsSince(ws.repo, sha)).toEqual([]);
    expect(branchFiles(ws.repo)).toEqual(files);
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes\n' });
    expect(await configFiles(ws.projectId)).toMatchObject({ 'apps/site/index.html': '<h1>Site</h1>\n', 'scripts/run.sh': 'echo 1\n', 'README.md': '# Synthetic\n' });
    expect(Object.keys(await configFiles(ws.projectId)).filter((path) => path.startsWith('memory'))).toEqual([]);
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'ok', lastErrorCode: null, pending: false });
    expect([await conflictsOf(ws.projectId), await heldOf(ws.projectId)]).toEqual([[], {}]);
  });

  test('afterwards each path travels both ways: memory/ with /Memory, the rest with the config volume', async () => {
    const { ws } = await synced();
    await settle();
    await ws.repo.push({ 'memory/notes.md': '# Notes 2\n', 'memory/people/new.md': 'New\n', 'scripts/run.sh': 'echo 2\n' });
    await settle();
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes 2\n', '/Memory/people/new.md': 'New\n' });
    expect((await configFiles(ws.projectId))['scripts/run.sh']).toBe('echo 2\n');
    const sha = tip(ws);
    memory(ws, 'notes.md', '# Notes 3\n');
    memory(ws, 'people/new.md', null);
    await saveConfig(ws.projectId, { 'apps/site/index.html': '<h1>New</h1>\n' });
    await settle();
    expect(branchFiles(ws.repo)).toMatchObject({ 'memory/notes.md': '# Notes 3\n', 'apps/site/index.html': '<h1>New</h1>\n' });
    expect(Object.keys(branchFiles(ws.repo))).not.toContain('memory/people/new.md');
    expect(commitsSince(ws.repo, sha).flatMap((c) => c.files).sort()).toEqual(['apps/site/index.html', 'memory/notes.md', 'memory/people/new.md']);
    // The backup is nobody's side.
    await editFolder(ws.projectId, 'scripts/run.sh', 'echo old\n');
    expect(await settle()).toBeLessThan(3);
    expect(branchFiles(ws.repo)['scripts/run.sh']).toBe('echo 2\n');
  });

  test('changes that waited on either side at the switch still go over, a deletion included', async () => {
    const { ws } = await synced(async (w) => {
      await editFolder(w.projectId, 'scripts/run.sh', 'echo kortix\n');
      await editFolder(w.projectId, 'Apps/site/index.html', null);
      await editFolder(w.projectId, 'Memory/notes.md', '# Kortix\n');
      await w.repo.push({ 'README.md': '# From git\n' });
    });
    await settle();
    expect(branchFiles(ws.repo)).toMatchObject({ 'scripts/run.sh': 'echo kortix\n', 'memory/notes.md': '# Kortix\n', 'README.md': '# From git\n' });
    expect(Object.keys(branchFiles(ws.repo))).not.toContain('apps/site/index.html');
    expect((await configFiles(ws.projectId))['README.md']).toBe('# From git\n');
    expect(await conflictsOf(ws.projectId)).toEqual([]);
  });

  test('an ignored file and one with a secret stay out of the repository, on the volume as in /Project', async () => {
    const { ws, sha } = await synced(async (w) => {
      await editFolder(w.projectId, 'scripts/env.local', 'x\n');
      await editFolder(w.projectId, 'scripts/key.py', SECRET);
      await settle();
    });
    await settle();
    expect(await configFiles(ws.projectId)).toMatchObject({ 'scripts/env.local': 'x\n', 'scripts/key.py': SECRET });
    expect(commitsSince(ws.repo, sha)).toEqual([]);
    expect(await heldOf(ws.projectId)).toEqual({ 'scripts/key.py': 'secret' });
    // Clean again, it goes; the version that held the secret does not.
    await saveConfig(ws.projectId, { 'scripts/key.py': 'print(1)\n' });
    await settle();
    expect(branchFiles(ws.repo)['scripts/key.py']).toBe('print(1)\n');
    expect(commitsSince(ws.repo, sha)).toHaveLength(1);
  });

  test('a file the volume cannot hold is no deletion: it stays in the repository', async () => {
    const ws = await folderWorkspace({}, { repo: REPO, sync: true });
    await settle();
    const big = 'x'.repeat(11 * 1024 * 1024);
    await editFolder(ws.projectId, 'data/big.txt', big);
    await settle();
    expect(branchFiles(ws.repo)['data/big.txt']!.length).toBe(big.length);
    const sha = tip(ws);
    await switchOn(ws, { acceptLeftOut: true });
    await settle();
    expect(commitsSince(ws.repo, sha)).toEqual([]);
    expect(await heldOf(ws.projectId)).toEqual({ 'data/big.txt': 'too_large' });
  });
});

test('without the sync, the one-way export sends the moved files, and neither an ignored one nor one with a secret', async () => {
  const ws = await folderWorkspace({ '.gitignore': '*.local\n', 'scripts/run.sh': 'echo 1\n', 'scripts/env.local': 'x\n', 'scripts/key.py': SECRET });
  await switchOn(ws);
  await runConfigGitExportTick();
  expect((await db.select().from(configGitExports).where(eq(configGitExports.projectId, ws.projectId)))[0]).toMatchObject({ status: 'ok' });
  const files = branchFiles(ws.repo);
  expect(files).toMatchObject({ 'scripts/run.sh': 'echo 1\n' });
  expect(Object.keys(files).filter((path) => ['scripts/env.local', 'scripts/key.py'].includes(path))).toEqual([]);
  expect(await tick()).toBe(0);
});

test('without the sync, what GitHub Actions runs stays as the repository has it: neither a write nor a delete goes', async () => {
  const workflow = '.github/workflows/build.yml';
  const repo = { [workflow]: 'on: push\n', '.github/actions/setup/action.yml': 'name: Setup\n', '.github/CODEOWNERS': '* @example\n' };
  const ws = await folderWorkspace({ ...repo, '.github/workflows/new.yml': 'on: push\n', 'scripts/run.sh': 'echo 1\n' }, { repo });
  await switchOn(ws);
  await runConfigGitExportTick();
  const github = () => Object.fromEntries(Object.entries(branchFiles(ws.repo)).filter(([path]) => path.startsWith('.github/')));
  expect(branchFiles(ws.repo)['scripts/run.sh']).toBe('echo 1\n');
  expect(github()).toEqual(repo);
  await saveConfig(ws.projectId, { [workflow]: 'on: [push, pull_request]\n', '.github/CODEOWNERS': '* @other\n' }, ['.github/actions/setup/action.yml']);
  await makeConfigExportDue(ws.projectId);
  await runConfigGitExportTick();
  expect(github()).toEqual({ ...repo, '.github/CODEOWNERS': '* @other\n' });
});
