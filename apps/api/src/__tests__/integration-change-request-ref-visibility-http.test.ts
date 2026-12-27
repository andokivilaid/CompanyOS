/**
 * A change request reads only branches its caller may open.
 *
 * A request names a base and a head branch. A session branch is named by its
 * session id. The branch list leaves out a branch of a session the caller may
 * not open, and the file, commit and eval reads answer it as a branch that
 * does not exist (`projectReadView(...).refsVisible`;
 * integration-branch-ref-read-visibility-http.test.ts). The change request
 * routes ask the same question of the request's two branches:
 *
 * - create refuses a `head_ref` or `base_ref` the caller may not open with the
 *   answer it gives for a branch that does not exist, and writes no row;
 * - GET, the diff, the merge preview, merge and revert answer 404 (the answer
 *   for a request that does not exist) for a request that names such a branch,
 *   even one the caller created; the list, the review inbox (its list, its
 *   one-item read and its Needs you count), `superseded_by`, `also_merged` and
 *   `also_reverted` leave it out;
 * - a UUID in upper case is matched with its case in the list's SQL as in the
 *   one-request read, so both leave out the same request;
 * - the session's own person reads it, and a request on the caller's own
 *   session branch works end to end.
 *
 * The caller is a person with a custom role: every Manager action but
 * `project.members.manage`, so it may push and reads only its own work and
 * the sessions it may open. The hidden branch is a Manager's private session's.
 * (A Manager outside a private channel, and session tokens of a spawn chain:
 * integration-change-request-ref-reach-http.test.ts.)
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, changeRequests } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { clearAuthorizeCaches } from '../iam/authorize';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';
import { insertIntoView } from './helpers/compat-views';

let world: AutomergeWorld;
/** May push; holds every Manager action but `project.members.manage`. */
const WRITER = crypto.randomUUID();
const writerRole = crypto.randomUUID();
let writer = '';
let manager = '';
/** A Manager's private session, branch named by its session id: hidden from WRITER. */
let hidden: MintedSession;
/** WRITER's own session, branch named by its session id. */
let own: MintedSession;

const base = () => `/v1/projects/${world.project.project_id}/change-requests`;

const send = (method: 'GET' | 'POST', path: string, token: string, body?: Record<string, unknown>) =>
  app.request(`${base()}${path ? `/${path}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function answer(res: Response): Promise<{ status: number; body: unknown }> {
  return { status: res.status, body: await res.json() };
}

/** The rows of this project whose head or base is `ref`. */
const rowsNaming = (ref: string) =>
  db
    .select({ crId: changeRequests.crId })
    .from(changeRequests)
    .where(and(
      eq(changeRequests.projectId, world.project.project_id),
      sql`(${changeRequests.headRef} = ${ref} or ${changeRequests.baseRef} = ${ref})`,
    ));

/** A request row WRITER created, as an old row written before the create refused it. */
async function insertRequest(number: number, headRef: string, baseRef = 'main', status: 'open' | 'closed' | 'merged' = 'open'): Promise<void> {
  await db.insert(changeRequests).values({
    accountId: world.project.account_id,
    projectId: world.project.project_id,
    number,
    title: `Change ${number}`,
    baseRef,
    headRef,
    status,
    createdBy: WRITER,
    originSessionId: null,
  });
}

/** `GET /change-requests/<number>` as `token`: the request's `superseded_by`. */
const supersededBy = async (number: number, token: string): Promise<{ number: number } | null> => {
  const res = await send('GET', `${number}`, token);
  const body = (await res.json()) as { change_request: { superseded_by: { number: number } | null } };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.change_request.superseded_by;
};

/** `GET /review/items/cr:<id>` as `token`: the status. */
const inboxItem = async (number: number, token: string): Promise<number> => {
  const res = await app.request(`/v1/projects/${world.project.project_id}/review/items/cr:${(await world.row(number)).crId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.status;
};

/** `GET /review/summary` as `token`: `needs_you_total`. */
const needsYou = async (token: string): Promise<number> => {
  const res = await app.request(`/v1/projects/${world.project.project_id}/review/summary`, { headers: { Authorization: `Bearer ${token}` } });
  const body = (await res.json()) as { needs_you_total: number };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.needs_you_total;
};

const listed = async (token: string): Promise<number[]> => {
  const res = await app.request(`${base()}?status=all`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { change_requests: Array<{ number: number }> }).change_requests.map((cr) => cr.number);
};

const inbox = async (token: string): Promise<string> => {
  const res = await app.request(`/v1/projects/${world.project.project_id}/review/items`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return text;
};

beforeAll(async () => {
  world = await createAutomergeWorld('cr-ref-visibility');
  const accountId = world.project.account_id;
  const projectId = world.project.project_id;
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${WRITER}::uuid, ${`ref-visibility-${WRITER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: WRITER, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${writerRole}, ${accountId}, ${`writer-${writerRole.slice(0, 8)}`}, 'Manager without members.manage', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${writerRole}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action <> 'project.members.manage'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${WRITER}, ${writerRole}, 'project', ${projectId})`);
  clearAuthorizeCaches();
  writer = await world.personToken(WRITER);
  manager = await world.personToken(world.MANAGER);
  hidden = await world.session('builder', world.MANAGER, { branchIsSessionId: true });
  own = await world.session('builder', WRITER, { branchIsSessionId: true });
  world.providerPush(hidden.branch, { 'notes/hidden.md': 'hidden\n' });
  world.providerPush('writer-work', { 'notes/writer-work.md': 'writer\n' });
  // The precondition: the commit list refuses WRITER the hidden branch and gives the Manager it.
  const history = (token: string) =>
    app.request(`/v1/projects/${projectId}/commits?ref=${hidden.branch}`, { headers: { Authorization: `Bearer ${token}` } });
  expect((await history(writer)).status).toBe(404);
  const managerHistory = await history(manager);
  expect(managerHistory.status, await managerHistory.text()).toBe(200);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.role_assignments where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.role_permissions where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.roles where role_id = ${writerRole}::uuid`);
  await world.remove();
  await db.execute(sql`delete from auth.users where id = ${WRITER}::uuid`);
});

describe('create refuses a branch the caller may not open, as it refuses a branch that does not exist', () => {
  test('head_ref: the missing-branch answer, and no row is written', async () => {
    const missing = `no-such-branch-${crypto.randomUUID().slice(0, 8)}`;
    const absent = await answer(await send('POST', '', writer, { title: 'From a missing branch', head_ref: missing }));
    expect(absent.status, JSON.stringify(absent.body)).toBe(400);
    const refused = await answer(await send('POST', '', writer, { title: 'From a hidden branch', head_ref: hidden.branch }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(absent.status);
    expect(JSON.stringify(refused.body).replaceAll(hidden.branch, '<ref>')).toBe(JSON.stringify(absent.body).replaceAll(missing, '<ref>'));
    expect(await rowsNaming(hidden.branch)).toEqual([]);
  });

  test('base_ref: the missing-branch answer, and no row is written', async () => {
    const missing = `no-such-base-${crypto.randomUUID().slice(0, 8)}`;
    const absent = await answer(await send('POST', '', writer, { title: 'Into a missing base', head_ref: 'writer-work', base_ref: missing }));
    expect(absent.status, JSON.stringify(absent.body)).toBe(400);
    const refused = await answer(await send('POST', '', writer, { title: 'Into a hidden base', head_ref: 'writer-work', base_ref: hidden.branch }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(absent.status);
    expect(JSON.stringify(refused.body).replaceAll(hidden.branch, '<ref>')).toBe(JSON.stringify(absent.body).replaceAll(missing, '<ref>'));
    expect(await rowsNaming(hidden.branch)).toEqual([]);
  });
});

describe("a request that names a branch the caller may not open answers 404, even to its creator", () => {
  test('head: GET, diff, merge preview and merge answer 404; the request stays open, main does not move; the list and the inbox leave it out', async () => {
    await insertRequest(101, hidden.branch);
    const tip = world.tip('main');
    for (const [method, path, body] of [
      ['GET', '101', undefined],
      ['GET', '101/diff', undefined],
      ['GET', '101/merge-preview', undefined],
      ['POST', '101/merge', {}],
    ] as const) {
      const res = await answer(await send(method, path, writer, body));
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(404);
      expect(res.body).toEqual({ error: 'Change request not found' });
    }
    expect((await world.row(101)).status).toBe('open');
    expect(world.tip('main')).toBe(tip);
    expect(await listed(writer)).not.toContain(101);
    expect(await inbox(writer)).not.toContain(hidden.branch);
    expect(await inboxItem(101, writer)).toBe(404);
    // The session's person reads it, lists it and sees it in the inbox.
    const shown = await send('GET', '101', manager);
    expect(shown.status, await shown.clone().text()).toBe(200);
    expect(await listed(manager)).toContain(101);
    expect(await inbox(manager)).toContain(hidden.branch);
    expect(await inboxItem(101, manager)).toBe(200);
  });

  test('base: GET and diff answer 404 to the creator; the list leaves it out', async () => {
    await insertRequest(102, 'writer-work', hidden.branch);
    for (const path of ['102', '102/diff']) {
      const res = await answer(await send('GET', path, writer));
      expect(res.status, `GET ${path}: ${JSON.stringify(res.body)}`).toBe(404);
    }
    expect(await listed(writer)).not.toContain(102);
    expect((await send('GET', '102', manager)).status).toBe(200);
  });

  test('revert: a merged request on the hidden branch answers 404 to its creator; the merge stays', async () => {
    world.providerPush(hidden.branch, { 'notes/hidden-103.md': 'hidden 103\n' }, hidden.branch);
    await insertRequest(103, hidden.branch);
    const merged = await send('POST', '103/merge', manager, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    const tip = world.tip('main');
    const res = await answer(await send('POST', '103/revert', writer, {}));
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    const row = await world.row(103);
    expect(row.status).toBe('merged');
    expect(row.revertCommitSha).toBeNull();
    expect(world.tip('main')).toBe(tip);
  });
});

describe('what names other requests leaves out a request on a branch the caller may not open', () => {
  test('superseded_by: a closed request names no replacement on a hidden branch', async () => {
    world.providerPush('writer-revised', { 'notes/writer-revised.md': 'revised\n' });
    await insertRequest(110, 'writer-revised', 'main', 'closed');
    // The replacement: the same head, into the hidden branch.
    await insertRequest(111, 'writer-revised', hidden.branch);
    expect(await supersededBy(110, writer)).toBeNull();
    expect(await supersededBy(110, manager)).toMatchObject({ number: 111 });
  });

  test('GET reads the git credential and the read filter only for a request that uses them', async () => {
    await insertRequest(115, 'writer-work');
    await insertRequest(116, 'writer-work', 'main', 'merged');
    /** The database statements of one GET (`Server-Timing: db;desc="n=…"`), its caches warm. */
    const statements = async (number: number): Promise<number> => {
      await send('GET', `${number}`, writer);
      const res = await send('GET', `${number}`, writer);
      expect(res.status, await res.clone().text()).toBe(200);
      const count = /\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1];
      expect(count, 'Server-Timing names the statement count').toBeDefined();
      return Number(count);
    };
    // The open one reads its credential and its row again; a merged one has no live tips and no replacement.
    expect((await statements(115)) - (await statements(116))).toBeGreaterThanOrEqual(4);
  });

  test('also_merged and also_reverted: a merge and its revert that carried a request on a hidden branch do not name it', async () => {
    const carried = await world.session('builder', world.MANAGER, { branchIsSessionId: true });
    world.providerPush(carried.branch, { 'notes/carried.md': 'carried\n' });
    // WRITER's branch is stacked on the hidden one: its merge carries the hidden request.
    world.providerPush('writer-stack', { 'notes/writer-stack.md': 'stack\n' }, carried.branch);
    await insertRequest(120, carried.branch);
    await insertRequest(121, 'writer-stack');
    const merged = await send('POST', '121/merge', writer, {});
    const mergedBody = (await merged.json()) as { also_merged: unknown[] };
    expect(merged.status, JSON.stringify(mergedBody)).toBe(200);
    expect((await world.row(120)).status).toBe('merged');
    expect(mergedBody.also_merged).toEqual([]);
    const reverted = await send('POST', '121/revert', writer, {});
    const revertedBody = (await reverted.json()) as { also_reverted: unknown[] };
    expect(reverted.status, JSON.stringify(revertedBody)).toBe(200);
    expect((await world.row(120)).revertCommitSha).not.toBeNull();
    expect(revertedBody.also_reverted).toEqual([]);
  });

  test('the Needs you count: one open request on a hidden branch does not count; one the caller may read does', async () => {
    const [writerBefore, managerBefore] = [await needsYou(writer), await needsYou(manager)];
    await insertRequest(130, 'writer-work');
    await insertRequest(131, hidden.branch);
    // Exact deltas: a count that fails reads 0 and fails here too.
    expect((await needsYou(writer)) - writerBefore).toBe(1);
    expect((await needsYou(manager)) - managerBefore).toBe(2);
  });

  test('a UUID in upper case: the list and the one-request read leave out the same request', async () => {
    await insertRequest(140, hidden.branch.toUpperCase());
    expect(await listed(writer)).not.toContain(140);
    expect((await send('GET', '140', writer)).status).toBe(404);
    // The full view reads both.
    expect(await listed(manager)).toContain(140);
    expect((await send('GET', '140', manager)).status).toBe(200);
  });
});

describe("a request on the caller's own session branch works end to end", () => {
  test('create 201, GET, diff and merge 200; the list names it', async () => {
    await world.pushBranch(own.branch, { 'notes/own.md': 'own\n' });
    const opened = await send('POST', '', writer, { title: 'From my session', head_ref: own.branch });
    const created = (await opened.json()) as { number: number; head_ref: string };
    expect(opened.status, JSON.stringify(created)).toBe(201);
    expect(created.head_ref).toBe(own.branch);
    const got = await send('GET', `${created.number}`, writer);
    expect(got.status, await got.clone().text()).toBe(200);
    const diff = await send('GET', `${created.number}/diff`, writer);
    const diffBody = (await diff.json()) as { files?: Array<{ path?: string; filename?: string }> };
    expect(diff.status, JSON.stringify(diffBody)).toBe(200);
    expect(JSON.stringify(diffBody.files)).toContain('notes/own.md');
    expect(await listed(writer)).toContain(created.number);
    const merged = await send('POST', `${created.number}/merge`, writer, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect(world.fileOnMain('notes/own.md')).toBe('own\n');
  });
});
