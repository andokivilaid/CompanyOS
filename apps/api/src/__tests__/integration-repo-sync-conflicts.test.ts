/** GitHub sync when both sides changed the same file (projects/repo-sync): the newer copy wins, and the other one stays in history. */
import { describe, expect, test } from 'bun:test';
import { platinum } from './helpers/config-import';
import { branchFiles, configFiles, conflictsOf, editFolder, everOnBranch, folderFiles, installRepoSyncSuite, linkOf, MANIFEST, REPO, saveConfig, settle, syncedWorkspace, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-conflicts.test.ts');

const HOUR = 3_600_000;
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
const doc = (changes: Record<number, string> = {}) => `${LINES.map((line, i) => changes[i + 1] ?? line).join('\n')}\n`;

describe('GitHub sync: conflicts', () => {
  test('different lines of one file: both changes are kept, on both sides', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'agents/writer.md': doc(), 'docs/guide.md': doc() });
    await settle();
    await ws.repo.push({ 'agents/writer.md': doc({ 1: 'from GitHub' }), 'docs/guide.md': doc({ 1: 'from GitHub' }) });
    await saveConfig(ws.projectId, { 'agents/writer.md': doc({ 12: 'from Kortix' }) });
    await editFolder(ws.projectId, 'docs/guide.md', doc({ 12: 'from Kortix' }));
    await settle();
    const both = doc({ 1: 'from GitHub', 12: 'from Kortix' });
    expect((await configFiles(ws.projectId))['agents/writer.md']).toBe(both);
    expect((await folderFiles(ws.projectId))['docs/guide.md']).toBe(both);
    expect(branchFiles(ws.repo)).toMatchObject({ 'agents/writer.md': both, 'docs/guide.md': both });
    expect(await conflictsOf(ws.projectId)).toEqual([]);
  });

  test('the same line of a /Project file, GitHub newer: GitHub wins, and the Kortix copy is in the branch history', async () => {
    const ws = await syncedWorkspace();
    await settle();
    platinum.now = () => Date.now() - HOUR;
    await editFolder(ws.projectId, 'README.md', '# Kortix\n');
    platinum.now = () => Date.now();
    await ws.repo.push({ 'README.md': '# GitHub\n' });
    await settle();
    expect((await folderFiles(ws.projectId))['README.md']).toBe('# GitHub\n');
    expect(branchFiles(ws.repo)['README.md']).toBe('# GitHub\n');
    expect(everOnBranch(ws.repo, 'README.md')).toContain('# Kortix\n');
    const [conflict, ...more] = await conflictsOf(ws.projectId);
    expect(more).toEqual([]);
    expect(conflict).toMatchObject({ path: 'README.md', winner: 'github', reason: 'newer' });
    // The status names the commit that holds the losing copy.
    expect(everOnBranch(ws.repo, 'README.md').length).toBe(4);
    expect(conflict!.commitSha).toMatch(/^[0-9a-f]{40}$/);
  });

  test('the same line of a /Project file, Kortix newer: Kortix wins, and the GitHub copy is in the branch history', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const pushed = await ws.repo.push({ 'README.md': '# GitHub\n' });
    platinum.now = () => Date.now() + HOUR;
    await editFolder(ws.projectId, 'README.md', '# Kortix\n');
    await settle();
    expect((await folderFiles(ws.projectId))['README.md']).toBe('# Kortix\n');
    expect(branchFiles(ws.repo)['README.md']).toBe('# Kortix\n');
    expect(everOnBranch(ws.repo, 'README.md')).toContain('# GitHub\n');
    expect(await conflictsOf(ws.projectId)).toEqual([{ path: 'README.md', winner: 'kortix', reason: 'newer', commitSha: pushed, versionId: null }]);
  });

  test('the same line of a config file: the newer one wins either way, and the volume keeps the Kortix version', async () => {
    const ws = await syncedWorkspace();
    await settle();
    platinum.now = () => Date.now() - HOUR;
    const lost = await saveConfig(ws.projectId, { 'agents/writer.md': 'Kortix text.\n' });
    platinum.now = () => Date.now();
    await ws.repo.push({ 'agents/writer.md': 'GitHub text.\n' });
    await settle();
    expect((await configFiles(ws.projectId))['agents/writer.md']).toBe('GitHub text.\n');
    expect(branchFiles(ws.repo)['agents/writer.md']).toBe('GitHub text.\n');
    expect(await conflictsOf(ws.projectId)).toEqual([{ path: 'agents/writer.md', winner: 'github', reason: 'newer', commitSha: null, versionId: lost }]);

    await ws.repo.push({ 'agents/writer.md': 'GitHub again.\n' });
    platinum.now = () => Date.now() + HOUR;
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Kortix again.\n' });
    await settle();
    expect((await configFiles(ws.projectId))['agents/writer.md']).toBe('Kortix again.\n');
    expect(branchFiles(ws.repo)['agents/writer.md']).toBe('Kortix again.\n');
  });

  test('one side deleted the file, the other edited it: the edit is kept on both sides', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push({ 'README.md': null, 'memory/notes.md': '# Edited in GitHub\n' });
    await editFolder(ws.projectId, 'README.md', '# Edited in Kortix\n');
    await editFolder(ws.projectId, 'Memory/notes.md', null);
    await settle();
    expect(await folderFiles(ws.projectId)).toMatchObject({ 'README.md': '# Edited in Kortix\n', 'Memory/notes.md': '# Edited in GitHub\n' });
    expect(branchFiles(ws.repo)).toMatchObject({ 'README.md': '# Edited in Kortix\n', 'memory/notes.md': '# Edited in GitHub\n' });
    expect((await conflictsOf(ws.projectId)).map(({ path, winner, reason }) => ({ path, winner, reason })).sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: 'README.md', winner: 'kortix', reason: 'edit_kept' },
      { path: 'memory/notes.md', winner: 'github', reason: 'edit_kept' },
    ]);
  });

  test('the same change on both sides is no conflict and no commit', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const pushed = await ws.repo.push({ 'README.md': '# Same\n', 'agents/writer.md': 'Same.\n' });
    await editFolder(ws.projectId, 'README.md', '# Same\n');
    const version = await saveConfig(ws.projectId, { 'agents/writer.md': 'Same.\n' });
    await settle();
    expect(tip(ws)).toBe(pushed);
    expect(await linkOf(ws.projectId)).toMatchObject({ configVersionId: version, commitSha: pushed, status: 'ok' });
    expect(await conflictsOf(ws.projectId)).toEqual([]);
  });

  test('merged lines that make an invalid manifest are not used: the newer copy wins', async () => {
    // Two agents of one name, each added at another place: the line merge is clean, the manifest is not.
    const agents = (first: string[], last: string[]) => `kortix_version: 3\nagents:\n${first.join('')}  writer:\n    prompt_file: agents/writer.md\n  a:\n    prompt_file: agents/writer.md\n  b:\n    prompt_file: agents/writer.md\n${last.join('')}`;
    const dup = '  helper:\n    prompt_file: agents/writer.md\n';
    const ws = await syncedWorkspace({ ...REPO, 'kortix.yaml': agents([], []) });
    await settle();
    await ws.repo.push({ 'kortix.yaml': agents([dup], []) });
    platinum.now = () => Date.now() + HOUR;
    await saveConfig(ws.projectId, { 'kortix.yaml': agents([], [dup]) });
    await settle();
    expect((await configFiles(ws.projectId))['kortix.yaml']).toBe(agents([], [dup]));
    expect(branchFiles(ws.repo)['kortix.yaml']).toBe(agents([], [dup]));
    expect(MANIFEST).toContain('writer');
  });
});
