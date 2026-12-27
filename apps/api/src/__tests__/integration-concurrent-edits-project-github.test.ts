/**
 * An agent writes a `/Project` file through its `/drives/project` mount while
 * GitHub pushes the same file (cell 4 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): the
 * sync waits until `/Project` is quiet (60 s, at most 10 min), then the newer
 * copy wins and the other one stays in the branch history.
 *
 * A mount write reaches storage without the API: the fake Platinum models it
 * as a write straight to the project drive's shared volume (`editFolder`),
 * with storage's modification time (`platinum.now`) and a new file version.
 * Real Platinum does the same for a mount write (probed 2026-12-23: the
 * version, mtime and head stamp move; the doc above has the run).
 */
import { describe, expect, test } from 'bun:test';
import { HOUR, pullAndPush } from './helpers/concurrent-edits';
import { platinum } from './helpers/config-import';
import { branchFiles, conflictsOf, editFolder, everOnBranch, folderFiles, installRepoSyncSuite, linkOf, settle, syncedWorkspace, tick, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-project-github.test.ts');

const QUIET = { quietMs: 60_000, maxMs: 600_000 };
const PATH = 'README.md';

/** A synced workspace, both sides settled, and a clock in seconds from now for the ticks. */
async function synced() {
  const ws = await syncedWorkspace();
  await settle();
  const start = Date.now();
  return { ws, at: (seconds: number) => () => new Date(start + seconds * 1000) };
}

describe('cell 4: an agent writes a /Project file through its mount while GitHub pushes the same file', () => {
  test('GitHub newer: nothing moves while the agent keeps writing; 60 s after its last write GitHub wins on both sides, and the agent copy is in the branch history', async () => {
    const { ws, at } = await synced();
    // Storage stamps the agent's writes an hour before the push.
    platinum.now = () => Date.now() - HOUR;
    await editFolder(ws.projectId, PATH, '# Agent draft\n');
    const pushed = await pullAndPush(ws.repo, { [PATH]: '# GitHub\n' });
    await tick(QUIET, at(0));
    await editFolder(ws.projectId, PATH, '# Agent final\n');
    await tick(QUIET, at(30));
    await tick(QUIET, at(89));
    // 59 s after the last write: each side still holds its own copy.
    expect(tip(ws)).toBe(pushed);
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Agent final\n');
    expect((await linkOf(ws.projectId)).pending).toBe(true);

    await tick(QUIET, at(91));
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# GitHub\n');
    expect(branchFiles(ws.repo)[PATH]).toBe('# GitHub\n');
    expect(everOnBranch(ws.repo, PATH)).toContain('# Agent final\n');
    expect(await conflictsOf(ws.projectId)).toMatchObject([{ path: PATH, winner: 'github', reason: 'newer' }]);
  });

  test('agent newer: after the quiet minute the agent copy wins on both sides, and the GitHub copy is in the branch history', async () => {
    const { ws, at } = await synced();
    const pushed = await pullAndPush(ws.repo, { [PATH]: '# GitHub\n' });
    platinum.now = () => Date.now() + HOUR;
    await editFolder(ws.projectId, PATH, '# Agent\n');
    await tick(QUIET, at(0));
    expect(tip(ws)).toBe(pushed);
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Agent\n');
    await tick(QUIET, at(61));
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Agent\n');
    expect(branchFiles(ws.repo)[PATH]).toBe('# Agent\n');
    expect(everOnBranch(ws.repo, PATH)).toContain('# GitHub\n');
    expect(await conflictsOf(ws.projectId)).toEqual([{ path: PATH, winner: 'kortix', reason: 'newer', commitSha: pushed, versionId: null }]);
  });

  test('an agent that never stops writing: the sync waits at most 10 minutes from its first write, then the newer copy wins', async () => {
    const { ws, at } = await synced();
    platinum.now = () => Date.now() - HOUR;
    const pushed = await pullAndPush(ws.repo, { [PATH]: '# GitHub\n' });
    // A write every 55 s: the folder is never quiet for a minute.
    for (let s = 0; s < 600; s += 55) {
      await editFolder(ws.projectId, PATH, `# Agent at ${s} s\n`);
      await tick(QUIET, at(s));
    }
    expect(tip(ws)).toBe(pushed);
    await editFolder(ws.projectId, PATH, '# Agent at 600 s\n');
    await tick(QUIET, at(600));
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# GitHub\n');
    expect(everOnBranch(ws.repo, PATH)).toContain('# Agent at 600 s\n');
  });
});
