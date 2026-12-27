/**
 * A Files write that replaces a file keeps its permission bits. Storage gives a
 * write without bits 0644, so an upload or an editor save over a script used to
 * drop its executable bit: a session that runs the script from /Project then
 * got "Permission denied".
 *
 * Storage is faked at the volumes module (the only module that talks to it);
 * the routes, authorization and the DB are real. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

/** The files storage holds: path → permission bits. */
const stored = new Map<string, number>();
const writes: Array<{ path: string; mode?: number }> = [];
const plans: unknown[] = [];

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 16,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array, opts: { mode?: number }) => {
    writes.push({ path, ...(opts.mode !== undefined ? { mode: opts.mode } : {}) });
    return { path, size: body.byteLength };
  },
  planVolumeUpload: async (_v: string, plan: unknown) => {
    plans.push(plan);
    return { upload_id: 'up-1', missing: [], expires_at: null };
  },
  statVolumeFile: async (_v: string, path: string) => {
    const mode = stored.get(path);
    if (mode === undefined) throw new realVolumes.DriveStorageError(404, 'Not found', 'not_found');
    return { path, type: 'file', size: 3, mtime: 1, version: 'v1', mode };
  },
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive, openVolumeFor } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
let driveId = '';
let token = '';

const put = (path: string, body: string) =>
  app.request(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, {
    method: 'PUT',
    body,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
  });

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-drive-write-keeps-mode');
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'drive-write-keeps-mode' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'drive-write-keeps-mode',
    repoUrl: 'https://example.test/drive-write-keeps-mode.git',
    metadata: { experimental: { volumes: true, shared_drives: true } },
  });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  token = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'keeps-mode-owner' })).secretKey;
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('PUT /drives/:id/files/content over an existing file', () => {
  test('an executable script stays executable: the write carries its bits (0755)', async () => {
    stored.set('/scripts/run.sh', 0o755);
    const res = await put('/scripts/run.sh', 'echo v2\n');
    expect(res.status).toBe(200);
    expect(writes.at(-1)).toEqual({ path: '/scripts/run.sh', mode: 0o755 });
  });

  test('a plain file keeps its own bits (0640)', async () => {
    stored.set('/notes/a.md', 0o640);
    expect((await put('/notes/a.md', 'two')).status).toBe(200);
    expect(writes.at(-1)).toEqual({ path: '/notes/a.md', mode: 0o640 });
  });

  test('a new file carries no bits: storage gives it its default', async () => {
    expect((await put('/notes/new.md', 'one')).status).toBe(200);
    expect(writes.at(-1)).toEqual({ path: '/notes/new.md' });
  });
});

describe('POST /drives/:id/files/upload (the block upload) over an existing file', () => {
  test('the upload plan carries the bits of the file it replaces', async () => {
    stored.set('/scripts/big.sh', 0o755);
    const res = await app.request(`/v1/drives/${driveId}/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/scripts/big.sh', size: 3, blocks: ['a'.repeat(64)] }),
    });
    expect(res.status).toBe(200);
    expect(plans.at(-1)).toEqual({ files: [{ path: '/scripts/big.sh', size: 3, blocks: ['a'.repeat(64)], mode: 0o755 }], overwrite: true });
  });
});
