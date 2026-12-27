// Files index → folder over actual local HTTP, real PostgreSQL, and the real
// storage adapter. Only the provider is a loopback server; no hosted faults.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, drives, projectMembers } from '@kortix/db';
import { config } from '../config';
import { db } from '../shared/db';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';
import { seedProject } from './helpers/integration-fixtures';

let refusal = false;
let statsCalls = 0;
const provider = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/v1/volumes/synthetic-stats-volume') {
      statsCalls++;
      if (refusal) return Response.json({ code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '5' } });
      return Response.json({ id: 'synthetic-stats-volume', logical_bytes: 12, file_count: 1 });
    }
    if (path === '/v1/volumes/synthetic-stats-volume/files') {
      return Response.json({ entries: [{ path: '/Company', type: 'dir', size: 0, mtime: 0 }], next_cursor: null });
    }
    if (path === '/v1/volumes/limits') return Response.json({});
    return Response.json({ code: 'not_found' }, { status: 404 });
  },
});
const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
const original = { key: config.PLATINUM_API_KEY, url: config.PLATINUM_API_URL };
let projectId = '';
let driveId = '';
let token = '';
const get = (path: string) => fetch(`http://127.0.0.1:${api.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-drive-stats-abort');
  config.PLATINUM_API_KEY = 'synthetic-key';
  config.PLATINUM_API_URL = `http://127.0.0.1:${provider.port}`;
  const userId = crypto.randomUUID();
  const project = await seedProject('drive-stats-abort');
  projectId = project.project_id;
  await insertIntoView(db, accountMembers, [{ userId, accountId: project.account_id, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ userId, accountId: project.account_id, projectId, projectRole: 'manager' }]);
  token = (await createAccountToken({ accountId: project.account_id, userId, name: 'synthetic-stats' })).secretKey;
  driveId = crypto.randomUUID();
  await db.insert(drives).values({ driveId, accountId: project.account_id, projectId, kind: 'project', name: 'Files', platinumVolumeId: 'synthetic-stats-volume', platinumVolumeName: 'synthetic-stats-volume' });
});
afterAll(() => {
  api.stop(true); provider.stop(true);
  config.PLATINUM_API_KEY = original.key;
  config.PLATINUM_API_URL = original.url;
});

test('a five-second stats retry returns null within its three-second budget and preserves the root folder', async () => {
  const healthy = await get(`/v1/drives?projectId=${projectId}`);
  expect(healthy.status).toBe(200);
  const healthyBody = await healthy.json();
  expect(healthyBody.drives[0]).toMatchObject({ driveId, sizeBytes: 12, fileCount: 1 });
  const folder = await get(`/v1/drives/${driveId}/files?path=/`);
  expect(folder.status).toBe(200);
  const folderBody = await folder.json();
  expect(folderBody.entries).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/Company', type: 'dir' })]));
  statsCalls = 0;
  refusal = true;
  const at = performance.now();
  const degraded = await get(`/v1/drives?projectId=${projectId}`);
  expect(degraded.status).toBe(200);
  const degradedBody = await degraded.json();
  const elapsed = performance.now() - at;
  expect(elapsed).toBeLessThan(3_800);
  expect(elapsed).toBeGreaterThanOrEqual(2_900);
  expect(statsCalls).toBe(1);
  expect(degradedBody.drives[0]).toEqual({ ...healthyBody.drives[0], sizeBytes: null, fileCount: null });
  const sameFolder = await get(`/v1/drives/${driveId}/files?path=/`);
  expect(sameFolder.status).toBe(200);
  expect(await sameFolder.json()).toEqual(folderBody);
  console.info(`Files HTTP: stats settled in ${elapsed.toFixed(1)} ms; one provider GET; identical folder`);
}, 10_000);
