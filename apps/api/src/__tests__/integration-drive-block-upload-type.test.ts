/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the upload type check of a Drive block upload. Block storage shares blocks
 * by their sha256, so a client can leave out the first block, or have sent it
 * as a later block of another upload. The commit reads the landed file, so
 * neither path stores a disguised program.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { accountMembers, accounts, projectMembers, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { ensureProjectDrive } from '../drives/service';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { headOf, installFakePlatinum, platinum, removeFakePlatinum } from './helpers/config-import';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MiB = 1024 * 1024;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, ...new Uint8Array(56)]);
const TEXT = new TextEncoder().encode('a'.repeat(MiB));
let token = '';
let driveId = '';
let volume = '';

const request = (method: string, path: string, body?: Uint8Array<ArrayBuffer> | object) =>
  app.request(`/v1/drives/${driveId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' },
    body: body instanceof Uint8Array ? body : JSON.stringify(body ?? {}),
  });
const plan = async (path: string, parts: Uint8Array[]) => {
  const res = await request('POST', '/files/upload', { path, size: parts.reduce((n, p) => n + p.byteLength, 0), blocks: parts.map(sha) });
  expect(res.status).toBe(200);
  return (await res.json()) as { uploadId: string; missing: string[] };
};
const commit = (uploadId: string) => request('POST', `/files/upload/${uploadId}/commit`);
const files = () => headOf(platinum.volumes.get(volume)!).files;

beforeAll(async () => {
  installFakePlatinum();
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'block-upload-type' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'Synthetic', repoUrl: 'https://example.test/r.git', metadata: {} });
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${OWNER}::uuid, ${`${OWNER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: true }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const }]);
  token = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, projectId: PROJECT, name: 'block-upload-type', agentGrant: null as any })).secretKey;
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  volume = drive.platinumVolumeName;
  // Storage already holds the program: the second block of an accepted text file.
  const carrier = await plan('/Shared/carrier.txt', [TEXT, ELF]);
  for (const part of [TEXT, ELF]) expect((await request('PUT', `/files/upload/${carrier.uploadId}/blocks/${sha(part)}`, part)).status).toBe(204);
  expect((await commit(carrier.uploadId)).status).toBe(200);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${ACCOUNT}::uuid`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${OWNER}::uuid`);
  removeFakePlatinum();
});

test('a plan asks for the first block even when storage holds it, and refuses a program there before anything lands', async () => {
  const upload = await plan('/Shared/photo.png', [ELF]);
  expect(upload.missing).toEqual([sha(ELF)]);
  const block = await request('PUT', `/files/upload/${upload.uploadId}/blocks/${sha(ELF)}`, ELF);
  expect(block.status).toBe(415);
  expect(await block.json()).toMatchObject({ code: 'upload_type_blocked' });
  expect(files().has('/Shared/photo.png')).toBe(false);
});

test('a client that skips the first block is refused at the commit, and the file is gone', async () => {
  const upload = await plan('/Shared/photo.png', [ELF]);
  const landed = platinum.volumes.get(volume)!.commits.length;
  const res = await commit(upload.uploadId);
  expect(res.status).toBe(415);
  expect(await res.json()).toMatchObject({ code: 'upload_type_blocked' });
  expect(platinum.volumes.get(volume)!.commits.length).toBe(landed + 2);
  expect(files().has('/Shared/photo.png')).toBe(false);
  expect(files().has('/Shared/carrier.txt')).toBe(true);
});

test('the read after a commit waits while storage still indexes it', async () => {
  const upload = await plan('/Shared/notes.txt', [TEXT]);
  platinum.pendingAfterCommit = 1;
  try {
    expect((await commit(upload.uploadId)).status).toBe(200);
  } finally {
    platinum.pendingAfterCommit = 0;
  }
  expect(files().has('/Shared/notes.txt')).toBe(true);
});
