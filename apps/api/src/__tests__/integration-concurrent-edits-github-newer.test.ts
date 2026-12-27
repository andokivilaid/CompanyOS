/**
 * An agent session saves one line of a config file, and GitHub pushes the
 * same line later (cell 1 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): GitHub
 * is newer and wins on both sides, as for a person; the agent version stays
 * in history; the agent's next save on that version answers 409
 * `config_conflict`. In both worlds an agent saves in (`WORLDS`). The agent
 * newer: `integration-concurrent-edits-agent-newer.test.ts`.
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { configWorld, FILE, headAs, HOUR, promptAs, pullAndPush, SAVES, saveAs, sha256, shaAtVersion, WORLDS } from './helpers/concurrent-edits';
import { branchFiles, configFiles, conflictsOf, installRepoSyncSuite, settle } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-github-newer.test.ts');
afterEach(() => setSystemTime());

describe.each(WORLDS)('$world', ({ pathAccess }) => {
  test('GitHub newer: GitHub wins on both sides, the agent version stays in history, and its next save on that version answers 409 config_conflict', async () => {
    const w = await configWorld(pathAccess);
    const saver = await w.agent('saver', SAVES);
    const saved = await saveAs(w, saver, await headAs(w, saver), { [FILE]: promptAs(w, 'Agent text.') }, -HOUR);
    expect(saved).toMatchObject({ status: 200, body: { status: 'applied', version: { author: { kind: 'agent', id: saver.sessionId } } } });
    const lost = (saved.body.version as { id: string }).id;

    await pullAndPush(w.ws.repo, { [FILE]: promptAs(w, 'GitHub text.') });
    await settle();
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, 'GitHub text.'));
    expect(branchFiles(w.ws.repo)[FILE]).toBe(promptAs(w, 'GitHub text.'));
    expect(await conflictsOf(w.ws.projectId)).toEqual([{ path: FILE, winner: 'github', reason: 'newer', commitSha: null, versionId: lost }]);
    expect(await shaAtVersion(w, lost, FILE)).toBe(sha256(promptAs(w, 'Agent text.')));

    const stale = await saveAs(w, saver, lost, { [FILE]: promptAs(w, 'Agent again.') });
    expect(stale).toMatchObject({ status: 409, body: { code: 'config_conflict' } });
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, 'GitHub text.'));
  });
});
