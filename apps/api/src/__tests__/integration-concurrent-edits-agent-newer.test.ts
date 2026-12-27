/**
 * GitHub pushes one line of a config file, and an agent session saves the
 * same line later (cell 1 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): the
 * agent is newer and wins on both sides, as a person would; the GitHub copy
 * stays in the branch history. In both worlds an agent saves in (`WORLDS`).
 * GitHub newer: `integration-concurrent-edits-github-newer.test.ts`.
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { configWorld, FILE, headAs, HOUR, promptAs, pullAndPush, SAVES, saveAs, WORLDS } from './helpers/concurrent-edits';
import { branchFiles, configFiles, conflictsOf, everOnBranch, installRepoSyncSuite, settle } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-agent-newer.test.ts');
afterEach(() => setSystemTime());

describe.each(WORLDS)('$world', ({ pathAccess }) => {
  test('agent newer: the agent version wins on both sides, and the GitHub copy stays in the branch history', async () => {
    const w = await configWorld(pathAccess);
    const saver = await w.agent('saver', SAVES);
    const base = await headAs(w, saver);
    const pushed = await pullAndPush(w.ws.repo, { [FILE]: promptAs(w, 'GitHub text.') });
    expect((await saveAs(w, saver, base, { [FILE]: promptAs(w, 'Agent text.') }, HOUR)).status).toBe(200);
    await settle();
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, 'Agent text.'));
    expect(branchFiles(w.ws.repo)[FILE]).toBe(promptAs(w, 'Agent text.'));
    expect(everOnBranch(w.ws.repo, FILE)).toContain(promptAs(w, 'GitHub text.'));
    expect(await conflictsOf(w.ws.projectId)).toEqual([{ path: FILE, winner: 'kortix', reason: 'newer', commitSha: pushed, versionId: null }]);
  });
});
