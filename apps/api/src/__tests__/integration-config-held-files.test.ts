/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the files a held config change proposes,
 * read at its diff's `files_ref` (`GET files/content` and `files/raw`).
 *
 * - An edited file and a new file read as proposed, never as the config has
 *   them now; a text file and exact bytes.
 * - The read asks the file routes' own read right first: a person who may read
 *   the change request and not the workspace's files gets 403.
 * - The read keeps the diff's scope: a path the diff leaves out answers 404,
 *   at the caller's own ref and at the ref of a person who sees it.
 * - The ref names what that diff showed: after a later write joins the
 *   change, the old ref answers 404. So does a removed file, a path the
 *   change does not hold, a merged change and any other `held:` ref.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { heldScopeFixtures } = await import('./helpers/held-scope-fixtures');
const { app } = await import('../index');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-files');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldf-' });
const { scopedWorkspace, heldSession } = heldScopeFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-files.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const query = (path: string, ref: string) => `?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`;
const content = (w: Workspace, path: string, ref: string) => call(w, 'GET', `/v1/projects/${w.projectId}/files/content${query(path, ref)}`);
/** `files/raw`: the status and the exact text of the bytes. */
async function raw(w: Workspace, path: string, ref: string) {
  const r = await app.request(`/v1/projects/${w.projectId}/files/raw${query(path, ref)}`, { headers: { authorization: `Bearer ${w.token}` } });
  return { status: r.status, type: r.headers.get('content-type'), text: await r.text() };
}
/** The diff of `crId` as `w`'s caller reads it. */
async function diffOf(w: Workspace, crId: string) {
  const r = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
  expect(r.status).toBe(200);
  return r.body as { head_sha: string; files_ref?: string; files: Array<{ path: string }> };
}

test('an edited file and a new file read as the held change proposes them; its scope, a later write and its merge bound the read', async () => {
  const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n', 'docs/gone.md': 'gone v1\n' });
  const write = await heldSession(w, writers.ownerId);
  const crId = await write({ 'agents/secretive.md': 'Synthetic hidden prompt v2.\n', 'docs/open.md': 'open v2\n', 'skills/fresh/SKILL.md': 'new v1\n' }, ['docs/gone.md']);

  const owner = (await diffOf(w, crId)).files_ref!;
  expect(await content(w, 'docs/open.md', owner)).toMatchObject({ status: 200, body: { path: 'docs/open.md', ref: owner, content: 'open v2\n' } });
  expect(await content(w, 'skills/fresh/SKILL.md', owner)).toMatchObject({ status: 200, body: { content: 'new v1\n' } });
  expect(await raw(w, 'docs/open.md', owner)).toEqual({ status: 200, type: 'application/octet-stream', text: 'open v2\n' });
  expect((await raw(w, 'skills/fresh/SKILL.md', owner)).text).toBe('new v1\n');
  expect((await content(w, 'agents/secretive.md', owner)).status).toBe(200);
  // Nothing was saved: the config still has the first text.
  expect((await content(w, 'docs/open.md', 'main')).body.content).toBe('open v1\n');

  // A removed file, a file the change does not hold, and a `held:` ref of another shape.
  for (const [path, ref] of [['docs/gone.md', owner], ['kortix.yaml', owner], ['docs/open.md', `held:${crId}`], ['docs/open.md', 'held:person']] as const) {
    expect([path, ref, (await content(w, path, ref)).status, (await raw(w, path, ref)).status]).toEqual([path, ref, 404, 404]);
  }

  // The manager's diff leaves the hidden prompt out: neither their ref nor the owner's serves it, or names it.
  const seen = await diffOf(manager.bearer, crId);
  expect(seen.files.map((f) => f.path)).not.toContain('agents/secretive.md');
  expect(seen.files_ref).not.toBe(owner);
  expect((await content(manager.bearer, 'docs/open.md', seen.files_ref!)).body.content).toBe('open v2\n');
  for (const ref of [seen.files_ref!, owner]) {
    expect((await raw(manager.bearer, 'agents/secretive.md', ref)).status).toBe(404);
    expect(await content(manager.bearer, 'agents/secretive.md', ref)).toMatchObject({ status: 404, body: { error: 'File not found' } });
  }
  // A person who may read the workspace's files and not its change requests: the diff and the read refuse them alike.
  // A split-pending account has no sole workspace, so the member holds only this role there.
  await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
  const outsider = await fx.personWithout(w, ['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.review.submit', 'project.review.act']);
  expect((await call(outsider.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).status).toBe(403);
  expect((await content(outsider.bearer, 'docs/open.md', owner)).status).toBe(403);
  expect((await raw(outsider.bearer, 'docs/open.md', owner)).status).toBe(403);

  // A person who may read the change request and not the workspace's files: the diff's lines, never a whole file.
  const reader = await fx.personWithout(w, ['project.file.read', 'project.file.write', 'project.agent.write', 'project.skill.write', 'project.command.write', 'project.gitops.push', 'project.gitops.merge']);
  const lines = (await diffOf(reader.bearer, crId)).files_ref!;
  expect((await content(reader.bearer, 'docs/open.md', 'main')).status).toBe(403);
  expect((await content(reader.bearer, 'docs/open.md', lines)).status).toBe(403);
  expect((await raw(reader.bearer, 'docs/open.md', lines)).status).toBe(403);

  // A later write joins the change: the first diff's ref shows no text that diff did not.
  expect(await write({ 'skills/more/SKILL.md': 'more v1\n' })).toBe(crId);
  expect((await content(w, 'docs/open.md', owner)).status).toBe(404);
  const joined = (await diffOf(w, crId)).files_ref!;
  expect((await content(w, 'skills/more/SKILL.md', joined)).body.content).toBe('more v1\n');

  // Merged: the held files are gone, and the diff's head is the version that has them.
  expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
  expect((await content(w, 'docs/open.md', joined)).status).toBe(404);
  const merged = await diffOf(w, crId);
  expect(merged.files_ref).toBeUndefined();
  expect((await content(w, 'docs/open.md', merged.head_sha)).body.content).toBe('open v2\n');
});
