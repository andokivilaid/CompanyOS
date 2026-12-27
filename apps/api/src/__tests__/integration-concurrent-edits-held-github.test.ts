/**
 * An agent's config change held for a person, and a GitHub push to the same
 * line before the merge (cell 2 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): the
 * sync never sends the held change, GitHub's copy lands, and the merge
 * answers 409 naming the file; nothing is lost and the change request stays
 * open. In both worlds an agent saves in (`WORLDS`).
 *
 * Bug B2 of that file (the change request named no conflict) is fixed: a
 * test reads the conflict before anyone merges, and the last one does so
 * while storage does not answer.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { DriveStorageError } from '../drives/volumes';
import * as volume from '../projects/config-volume';
import * as access from '../projects/lib/workspace-git-access';
import { setHeldPreviewBudgetForTests } from '../projects/held-changes';
import { changeRequestPath, configWorld, FILE, headAs, promptAs, PROPOSES, pullAndPush, request, saveAs, WORLDS } from './helpers/concurrent-edits';
import { branchFiles, configFiles, everOnBranch, installRepoSyncSuite, settle } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-held-github.test.ts');

/** An agent's change held for a person, a GitHub push to the same line, both sides settled, then a person's merge. */
async function heldThenPushedThenMerged(pathAccess: boolean) {
  const w = await configWorld(pathAccess);
  const drafter = await w.agent('drafter', PROPOSES);
  const held = await saveAs(w, drafter, await headAs(w, drafter), { [FILE]: promptAs(w, 'Agent proposal.') });
  expect(held).toMatchObject({ status: 202, body: { status: 'held', held: true } });
  const { cr_id: crId, number } = held.body.change_request as { cr_id: string; number: number };

  await pullAndPush(w.ws.repo, { [FILE]: promptAs(w, 'GitHub text.') });
  await settle();
  // With path_access on, an accept names the revision of the suggestion it read.
  const read = await request(w.owner, 'GET', changeRequestPath(w.ws, `/${number}`));
  const revision = (read.body.change_request as { metadata: { held_change: { revision?: number } } }).metadata.held_change.revision;
  const merged = await request(w.owner, 'POST', changeRequestPath(w.ws, `/${crId}/merge`), revision === undefined ? {} : { expected_revision: revision });
  return { w, crId, number, merged };
}

describe.each(WORLDS)('$world', ({ pathAccess }) => {
  test('the merge answers 409 MERGE_CONFLICT naming the file, nothing is saved, and the change request stays open with the agent text', async () => {
    const { w, crId, number, merged } = await heldThenPushedThenMerged(pathAccess);
    // A held change is no version: the sync never sent it, and GitHub's copy landed on the volume.
    expect(branchFiles(w.ws.repo)[FILE]).toBe(promptAs(w, 'GitHub text.'));
    expect(everOnBranch(w.ws.repo, FILE)).not.toContain(promptAs(w, 'Agent proposal.'));

    expect(merged).toMatchObject({ status: 409, body: { code: 'MERGE_CONFLICT', conflicts: [FILE] } });
    expect(merged.body.error).toBe(`Another write changed ${FILE} since change request #${number} was held. Nothing was merged. Close it; the agent makes the change again on the current config.`);
    expect((await configFiles(w.ws.projectId))[FILE]).toBe(promptAs(w, 'GitHub text.'));

    // Still open, and still holding the agent's text.
    expect(await request(w.owner, 'GET', changeRequestPath(w.ws, `/${number}`))).toMatchObject({ status: 200, body: { change_request: { cr_id: crId, status: 'open' } } });
    const diff = await request(w.owner, 'GET', changeRequestPath(w.ws, `/${crId}/diff`));
    expect(diff.status).toBe(200);
    expect(diff.body.patch).toContain('+      Agent proposal.\n');
  });
});

// One world is enough: the preview does not depend on path_access. The production setup: Drive-style.
test('before anyone merges, the change request and its merge preview name the conflict; both say it merges until the file moved', async () => {
  const w = await configWorld(true);
  const drafter = await w.agent('drafter', PROPOSES);
  const held = await saveAs(w, drafter, await headAs(w, drafter), { [FILE]: promptAs(w, 'Agent proposal.') });
  const { cr_id: crId, number } = held.body.change_request as { cr_id: string; number: number };
  const preview = () => request(w.owner, 'GET', changeRequestPath(w.ws, `/${crId}/merge-preview`));
  const detail = () => request(w.owner, 'GET', changeRequestPath(w.ws, `/${number}`));
  expect(await preview()).toMatchObject({ status: 200, body: { can_merge: true, conflicts: [] } });
  expect(await detail()).toMatchObject({ status: 200, body: { change_request: { held_merge: { can_merge: true, conflicts: [] } } } });

  await pullAndPush(w.ws.repo, { [FILE]: promptAs(w, 'GitHub text.') });
  await settle();
  expect(await preview()).toMatchObject({ status: 200, body: { can_merge: false, conflicts: [FILE] } });
  expect(await detail()).toMatchObject({ status: 200, body: { change_request: { status: 'open', held_merge: { can_merge: false, conflicts: [FILE] } } } });
});

// The merge preview was read from Postgres alone before it named conflicts: storage that is down or slow must not take the page away.
test.each([
  ['does not answer', async () => { throw new DriveStorageError(503, 'storage is down', 'unavailable'); }],
  ['is slow', () => new Promise<never>(() => {})],
] as const)('while the config volume %s, the request and its preview answer as they did without the check', async (_, read) => {
  const w = await configWorld(true);
  const drafter = await w.agent('drafter', PROPOSES);
  const held = await saveAs(w, drafter, await headAs(w, drafter), { [FILE]: promptAs(w, 'Agent proposal.') });
  const { cr_id: crId, number } = held.body.change_request as { cr_id: string; number: number };
  const down = spyOn(volume, 'readLiveConfigHead').mockImplementation(read);
  setHeldPreviewBudgetForTests(20);
  try {
    expect(await request(w.owner, 'GET', changeRequestPath(w.ws, `/${crId}/merge-preview`))).toMatchObject({ status: 200, body: { can_merge: true, conflicts: [], checked: false } });
    const detail = await request(w.owner, 'GET', changeRequestPath(w.ws, `/${number}`));
    expect(detail).toMatchObject({ status: 200, body: { change_request: { cr_id: crId, status: 'open' } } });
    expect(detail.body.change_request).not.toHaveProperty('held_merge');
  } finally {
    setHeldPreviewBudgetForTests(null);
    down.mockRestore();
  }
});

// What the caller may see is worked out from the served manifest, so it waits for storage too: it is inside the same limit.
test('while working out what the caller may see is slow, the merge preview still answers in time', async () => {
  const w = await configWorld(true);
  const drafter = await w.agent('drafter', PROPOSES);
  const held = await saveAs(w, drafter, await headAs(w, drafter), { [FILE]: promptAs(w, 'Agent proposal.') });
  const { cr_id: crId } = held.body.change_request as { cr_id: string };
  await pullAndPush(w.ws.repo, { [FILE]: promptAs(w, 'GitHub text.') });
  await settle();
  const slow = spyOn(access, 'viewHistoryHides').mockImplementation(() => new Promise<never>(() => {}));
  setHeldPreviewBudgetForTests(300);
  try {
    // Nobody knows yet which conflicts the caller may see: it names none, and says it did not check.
    expect(await request(w.owner, 'GET', changeRequestPath(w.ws, `/${crId}/merge-preview`))).toMatchObject({ status: 200, body: { conflicts: [], checked: false } });
    expect(slow).toHaveBeenCalled();
  } finally {
    setHeldPreviewBudgetForTests(null);
    slow.mockRestore();
  }
}, 15_000);
