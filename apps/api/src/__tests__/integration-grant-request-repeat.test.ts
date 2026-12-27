/**
 * Integration test (real local DB, real route): asking again for the same
 * access never answers 500. An open ask that expired still holds the unique
 * slot of open asks; the next ask closes it and opens a new one.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accessGrantRequests, accountMembers, accounts, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const FOLDER = `${crypto.randomUUID()}:/Reports`;
let token = '';

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'grant-request-repeat' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'grant-request-repeat', repoUrl: 'https://example.test/grant-request-repeat.git' });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  token = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'grant-request-repeat' })).secretKey;
});
afterAll(async () => {
  await db.delete(accessGrantRequests).where(eq(accessGrantRequests.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

const ask = async (body: Record<string, unknown> = {}) => {
  const res = await app.request(`/v1/projects/${PROJECT}/grant-requests`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ resource_type: 'folder', resource_id: FOLDER, level: 'write', ...body }),
  });
  return { status: res.status, body: (await res.json()) as { request_id?: string } };
};

test('the same ask again: the open one while it is open, a new one after each time it expired', async () => {
  const seen = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const first = await ask();
    expect(first.status).toBe(202);
    expect(seen.has(first.body.request_id!)).toBe(false);
    seen.add(first.body.request_id!);
    expect((await ask()).body.request_id).toBe(first.body.request_id);
    await db.update(accessGrantRequests).set({ expiresAt: new Date(Date.now() - 1_000).toISOString() }).where(eq(accessGrantRequests.id, first.body.request_id!));
  }
  // Many at once over the expired one: one new open ask, and every caller gets it.
  const answers = await Promise.all(Array.from({ length: 8 }, () => ask()));
  expect(answers.map((a) => a.status)).toEqual(Array(8).fill(202));
  expect(new Set(answers.map((a) => a.body.request_id)).size).toBe(1);
});

test('text the database cannot store is a bad request; a broken character is stored', async () => {
  await db.delete(accessGrantRequests).where(eq(accessGrantRequests.projectId, PROJECT));
  expect((await ask({ reason: 'I need\u0000 it' })).status).toBe(400);
  expect((await ask({ resource_id: `${FOLDER}\u0000x` })).status).toBe(400);
  expect((await ask({ reason: 'I need it \ud800' })).status).toBe(202);
});
