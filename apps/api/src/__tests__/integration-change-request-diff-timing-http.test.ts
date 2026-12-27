/** Authenticated loopback HTTP, private synthetic upstream and real PostgreSQL. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
// eslint-disable-next-line kortix-api/layers -- Exercise the assembled HTTP boundary without starting workers.
import { app } from '../app';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { createPartialStoreFixture, type PartialStoreFixture } from '../projects/git/__tests__/partial-store-fixture';
import { scopedProject, type ScopedProject } from './helpers/agent-skill-scope-workspace';

const exec = promisify(execFile);
let fixture: PartialStoreFixture;
let workspace: ScopedProject;
let server: ReturnType<typeof Bun.serve>;
let token: string;
let openId: string;
let mergedId: string;
let baseSha: string;
let headSha: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-change-request-diff-timing-http');
  fixture = await createPartialStoreFixture({ 'kortix.yaml': 'name: synthetic\n', 'notes.md': 'before\n' });
  baseSha = await fixture.push({}, 'base');
  headSha = await fixture.push({ 'notes.md': 'after\n' }, 'head', 'feature');
  // The merged snapshot outlives its branch; the open branch retains the same objects.
  await exec('git', ['--git-dir', fixture.upstream, 'update-ref', 'refs/heads/deleted', headSha]);
  workspace = await scopedProject('diff-timing', fixture.project.repoUrl, []);
  token = (await createAccountToken({ accountId: workspace.accountId, userId: workspace.users.OWNER, projectId: workspace.projectId, name: 'diff-timing' })).secretKey;
  const common = { accountId: workspace.accountId, projectId: workspace.projectId, title: 'Synthetic diff', baseRef: 'main', createdBy: workspace.users.OWNER };
  const rows = await db.insert(changeRequests).values([
    { ...common, number: 1, headRef: 'feature' },
    { ...common, number: 2, headRef: 'deleted', status: 'merged', baseCommitSha: baseSha, headCommitSha: headSha, mergedAt: new Date() },
  ]).returning();
  const open = rows.find((row) => row.number === 1);
  const merged = rows.find((row) => row.number === 2);
  if (!open || !merged) throw new Error('Missing synthetic change requests');
  openId = open.crId;
  mergedId = merged.crId;
  await exec('git', ['--git-dir', fixture.upstream, 'update-ref', '-d', 'refs/heads/deleted']);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
});

afterAll(async () => {
  server?.stop(true);
  await workspace?.remove();
  await fixture?.cleanup();
});

async function read(id: string) {
  return fetch(new URL(`/v1/workspaces/${workspace.projectId}/change-requests/${id}/diff`, server.url), {
    headers: { authorization: `Bearer ${token}` },
  });
}

test('cold and warm bursts report fixed stage timings on the real open and merged diff route', async () => {
  const denied = await fetch(new URL(`/v1/workspaces/${workspace.projectId}/change-requests/${openId}/diff`, server.url));
  expect(denied.status).toBe(401);
  expect(await denied.text()).not.toContain('notes.md');
  const evidence = [];
  for (const phase of ['cold', 'warm']) {
    const observations = await Promise.all(Array.from({ length: 75 }, async (_, index) => {
      const started = performance.now();
      const response = await read(index % 2 === 0 ? openId : mergedId);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.base_sha).toBe(baseSha);
      expect(body.head_sha).toBe(headSha);
      expect(body.files).toEqual([{ path: 'notes.md', old_path: null, status: 'modified', additions: 1, deletions: 1 }]);
      expect(body.patch).toContain('-before\n+after');
      expect(body.patch_truncated).toBe(false);
      const timing = response.headers.get('server-timing') ?? '';
      expect(timing).toContain('git_diff;dur=');
      // An open request asks the upstream for its tips every time. A merged one is two recorded commits: once the store holds them, it asks nothing.
      if (index % 2 === 0) expect(timing).toMatch(/git_(refresh|wait);dur=/);
      else if (phase === 'warm') expect(timing).not.toMatch(/git_(refresh|wait|objects);dur=/);
      for (const privateValue of [token, workspace.projectId, fixture.project.repoUrl, headSha, 'notes.md']) expect(timing).not.toContain(privateValue);
      return { duration: performance.now() - started, timing };
    }));
    const durations = observations.map((row) => row.duration).sort((a, b) => a - b);
    evidence.push({ phase, requests: 75, status: 200, p50_ms: Math.round(durations[37] ?? 0), p95_ms: Math.round(durations[71] ?? 0), observations });
  }
  // Synthetic aggregate timings only: no URL, token, repository path or identifier.
  const output = new URL('../../../../output/pr/', import.meta.url);
  await mkdir(output, { recursive: true });
  await writeFile(new URL('diff-timing.json', output), JSON.stringify(evidence, null, 2));
  // A direct upstream push must still change the next open read. Snapshot reads stay fixed.
  const newHead = await fixture.push({ 'notes.md': 'new head\n' }, 'push', 'feature');
  const newBase = await fixture.push({ 'base-only.md': 'base moved\n' }, 'base move', 'main');
  const live = await read(openId);
  expect(live.status).toBe(200);
  const liveBody = await live.json();
  expect(liveBody.base_sha).toBe(newBase);
  expect(liveBody.head_sha).toBe(newHead);
  expect(liveBody.patch).toContain('+new head');
  expect(liveBody.patch).not.toContain('base-only.md');
  const snapshot = await read(mergedId);
  expect(snapshot.status).toBe(200);
  const snapshotBody = await snapshot.json();
  expect(snapshotBody.base_sha).toBe(baseSha);
  expect(snapshotBody.head_sha).toBe(headSha);
  expect(snapshotBody.patch).toContain('+after');
}, 30_000);
