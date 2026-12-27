import * as timers from 'node:timers/promises';
/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the agent and skill scope of a held
 * config change fails closed when the configs it needs cannot decide it
 * (Config Volume Plan P4.4). The scope itself:
 * integration-config-held-scope.test.ts.
 *
 * - Past `HELD_SCOPE_MAX_BASES` (3) bases, when the config at a base does
 *   not load, when a read of the head fails while the held config compiles,
 *   and when the volume serves no head, a scoped person sees no held path
 *   but a manifest file at the root, and the merge answers 404 (409 with no
 *   head to merge on). The server logs why. A manifest path below the root
 *   is hidden then too.
 * - The diff of a merged change shows no path but a manifest file at the
 *   root when the config at its version does not load, or when the volume
 *   serves no head.
 * - A person the scope does not apply to diffs and merges as before.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { heldScopeFixtures, SCOPED, pathsOf, statusOf } = await import('./helpers/held-scope-fixtures');
const { and, eq } = await import('drizzle-orm');
const { configCompiled, configVolumes, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { logger } = await import('../lib/logger');
const { resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-scope-fail-closed');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldf-' });
const { scopedWorkspace, heldSession, hold, ownerSaves } = heldScopeFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
const storageSleep = spyOn(timers, 'setTimeout').mockResolvedValue(undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-scope-fail-closed.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  storageSleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

/** A `kortix_version = 1` manifest: a legacy root. */
const TOML = 'kortix_version = 1\n\n[project]\nname = "Synthetic"\n';

/** Runs `body` with `logger.warn` spied on; the lines it logged, as text. */
async function warnedDuring(body: () => Promise<void>): Promise<string[]> {
  const warn = spyOn(logger, 'warn');
  try {
    await body();
    return warn.mock.calls.map((args) => String(args[0]));
  } finally {
    warn.mockRestore();
  }
}

/** The config volume row of `w` names no head: no version to serve. */
async function dropHead(w: Workspace): Promise<void> {
  await db.update(configVolumes).set({ headVersionId: null }).where(eq(configVolumes.projectId, w.projectId));
}

describe('a scope that fails closed shows a manifest file at the root and hides every other held path', () => {
  test("the config volume serves no head: the scoped manager's diff shows the root manifests alone (kortix.yaml and kortix.toml), the diff of a merged change names no path, and the server logs why; the merge answers 409 with no path; the owner diffs every path", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    const merged = await hold(w, writers.ownerId, { 'prompts/merged.md': 'merged v1\n' });
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${merged}/merge`), {})).status).toBe(200);
    const crId = await hold(w, writers.ownerId, { 'kortix.yaml': `${SCOPED}# synthetic\n`, 'kortix.toml': TOML, 'docs/open.md': 'open v2\n' });
    await dropHead(w);

    const warned = await warnedDuring(async () => {
      const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
      expect(diff).toMatchObject({ status: 200, body: { files_changed: 2 } });
      expect(pathsOf(diff.body)).toEqual(['kortix.toml', 'kortix.yaml']);
      expect(diff.body.patch).not.toContain('open v2');
      const mergedDiff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${merged}/diff`));
      expect(mergedDiff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, patch: '' } });
    });
    expect(warned.filter((line) => line.includes('serves no head'))).toHaveLength(2);
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 409, body: { code: 'CR_HELD_BASE_UNAVAILABLE' } });
    expect(JSON.stringify(refused.body)).not.toContain('docs/open.md');
    expect(await statusOf(crId)).toBe('open');

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['docs/open.md', 'kortix.toml', 'kortix.yaml']);
    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${merged}/diff`))).body)).toEqual(['prompts/merged.md']);
  });

  test("a read of the head fails while the held config compiles: the scoped manager's diff shows the root manifest alone and the merge answers 404, and the server logs why; the owner merges once the read works", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    const crId = await hold(w, writers.ownerId, { 'kortix.yaml': `${SCOPED}# synthetic\n`, 'docs/open.md': 'open v2\n' });
    const head = fx.headOf(w);
    // The scope's read of the head's config is kept in memory: it still decides after the faults below.
    expect(pathsOf((await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['docs/open.md', 'kortix.yaml']);
    // The held compile reads the head's stored compile record, now gone, then Platinum, which fails every listing of the root.
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, head)));
    fake.inject(/^list \/$/, 503, 'unavailable', 1_000, { at: head });
    const mark = fake.writes.length;

    const warned = await warnedDuring(async () => {
      const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
      expect(diff).toMatchObject({ status: 200, body: { files_changed: 1 } });
      expect(pathsOf(diff.body)).toEqual(['kortix.yaml']);
      const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
      expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    });
    expect(warned.some((line) => line.includes('the held config does not decide the scope'))).toBe(true);
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    fake.clearFaults();
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/open.md')).toBe('open v2\n');
  });

  test("the live head cannot be read: the scoped manager's diff hides every held path but the root manifest, never falling back to the recorded head, and the merge merges nothing (503 config_volume_unavailable); the owner's merge saves once the read works", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    const crId = await hold(w, writers.ownerId, { 'kortix.yaml': `${SCOPED}# synthetic\n`, 'docs/open.md': 'open v2\n' });
    const head = fx.headOf(w);
    const mark = fake.writes.length;
    // The volume's own read (its head) fails for the diff and for the merge: each read is sent 3 times on a 503.
    fake.inject(/^other \/$/, 503, 'unavailable', 6, { volume: `vol_${w.label.replace(/[^a-z0-9]/g, '')}` });

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files_changed: 1 } });
    expect(pathsOf(diff.body)).toEqual(['kortix.yaml']);
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 503, body: { code: 'config_volume_unavailable' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    fake.clearFaults();
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/open.md')).toBe('open v2\n');
  });

  test("a manifest path below the root (config/kortix.yaml): a skill folder can hold it, so a scope that fails closed hides it too; the scoped manager's diff names no held path; the owner diffs every path", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'config/kortix.yaml': SCOPED, 'docs/open.md': 'open v1\n' });
    await db.update(projects).set({ manifestPath: 'config/kortix.yaml' }).where(eq(projects.projectId, w.projectId));
    const crId = await hold(w, writers.ownerId, { 'config/kortix.yaml': `${SCOPED}# synthetic\n`, 'docs/open.md': 'open v2\n' });
    await dropHead(w);

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, patch: '' } });
    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['config/kortix.yaml', 'docs/open.md']);
  });
});

describe('the scope fails closed when the configs it needs cannot decide it', () => {
  test("a held change written on four bases, one more than its scope reads: the scoped manager's diff names no held path and the merge answers 404, though the prompt is hidden at the fourth base alone; the owner diffs and merges every path", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    await ownerSaves(w, { 'kortix.yaml': ROSTER });
    const write = await heldSession(w, writers.ownerId);
    // Bases 1 to 3: `secretive` is no agent there, nor at the head below. The paths sort in base order.
    const crId = await write({ 'agents/a1.md': 'one\n' });
    await ownerSaves(w, { 'prompts/x.md': 'x1\n' });
    await write({ 'agents/a2.md': 'two\n' });
    await ownerSaves(w, { 'prompts/x.md': 'x2\n' });
    await write({ 'agents/a3.md': 'three\n' });
    // Base 4 declares `secretive`: its prompt file is hidden there alone.
    await ownerSaves(w, { 'kortix.yaml': SCOPED });
    expect(await write({ 'agents/secretive.md': 'Synthetic hidden prompt v2.\n' })).toBe(crId);
    await ownerSaves(w, { 'kortix.yaml': ROSTER });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, additions: 0, deletions: 0, patch: '' } });
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found', error: 'File not found. Nothing was merged.' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['agents/a1.md', 'agents/a2.md', 'agents/a3.md', 'agents/secretive.md']);
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
    expect(fx.fileAtHead(w, 'agents/a3.md')).toBe('three\n');
  });

  test("the config at the held change's base does not load: the scoped manager's diff names no held path and the merge answers 404; the owner diffs as before and merges once it loads", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    const base = fx.headOf(w);
    const crId = await hold(w, writers.ownerId, { 'docs/open.md': 'open v2\n' });
    await ownerSaves(w, { 'prompts/other.md': 'other v1\n' });
    // The base's compile record is gone and Platinum fails every read of its manifest: its config does not load.
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, base)));
    resetCompiledMemo();
    fake.inject(/^content \/kortix\.yaml$/, 503, 'unavailable', 1_000, { at: base });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, patch: '' } });
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);

    const full = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(full).toMatchObject({ status: 200, body: { files: [{ path: 'docs/open.md', status: 'modified' }] } });
    expect(full.body.patch).toContain('+open v2');
    fake.clearFaults();
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/open.md')).toBe('open v2\n');
  });

  test("the config at the version a held change merged into does not load: the scoped manager's diff of the merged change names no path; the owner diffs as before", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    const crId = await hold(w, writers.ownerId, { 'docs/open.md': 'open v2\n' });
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    const merged = fx.headOf(w);
    await ownerSaves(w, { 'prompts/other.md': 'other v1\n' });
    expect(pathsOf((await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['docs/open.md']);
    // The merged version's compile record is gone and Platinum fails every read of its manifest.
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, merged)));
    resetCompiledMemo();
    fake.inject(/^content \/kortix\.yaml$/, 503, 'unavailable', 1_000, { at: merged });

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, additions: 0, deletions: 0, patch: '' } });
    const full = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(full).toMatchObject({ status: 200, body: { files: [{ path: 'docs/open.md', status: 'modified' }], files_changed: 1 } });
    expect(full.body.patch).toContain('+open v2');
  });
});
