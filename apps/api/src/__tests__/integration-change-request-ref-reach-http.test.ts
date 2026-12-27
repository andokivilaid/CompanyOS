/**
 * Who reaches a change request's branches, past a person's own sessions.
 *
 * - A session token opens the branches of its own session, of the sessions
 *   it spawned, and of its spawn ancestors (its spawner, the spawner's
 *   spawner, a bounded chain of `metadata.spawned_by_session`, the link only
 *   the spawning box writes), each outside a private channel the token's
 *   person is not in. So a worker opens, reads and lists its change requests
 *   into its coordinator's branch. A session token outside that chain, or
 *   linked only by a person-set `parent_session_id`, gets the answer for a
 *   branch that does not exist, and 404 for a request that names it.
 * - A My Kortix session token merges a request into its own branch, named by
 *   its session id.
 * - A Manager outside a private channel does not read a request on the branch
 *   of a session in that channel: the list, GET, `superseded_by`, the inbox
 *   item and the Needs you count leave it out. The account owner, in the
 *   channel, reads it.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, session
 * tokens minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { changeRequests, projectSessions, projectSpaceMembers, projectSpaces } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { app } from '../index';
import { db } from '../shared/db';
import { bustSpaceAccess } from '../shared/space-access';
import { MANIFEST, createAutomergeWorld, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';

let world: AutomergeWorld;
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

const listed = async (token: string): Promise<number[]> => {
  const res = await app.request(`${base()}?status=all`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { change_requests: Array<{ number: number }> }).change_requests.map((cr) => cr.number);
};

/** A request row as one written before the create refused it. Returns its number. */
async function insertRequest(input: { number: number; headRef: string; baseRef?: string; createdBy: string; originSessionId?: string | null; status?: 'open' | 'closed' }): Promise<number> {
  await db.insert(changeRequests).values({
    accountId: world.project.account_id,
    projectId: world.project.project_id,
    number: input.number,
    title: `Change ${input.number}`,
    baseRef: input.baseRef ?? 'main',
    headRef: input.headRef,
    status: input.status ?? 'open',
    createdBy: input.createdBy,
    originSessionId: input.originSessionId ?? null,
  });
  return input.number;
}

/** A session `child` that `parent` spawned, linked as the spawn tools link it, started from `baseRef`. */
async function spawnedBy(child: MintedSession, parent: MintedSession, link: 'spawned_by_session' | 'parent_session_id', baseRef: string): Promise<void> {
  await db
    .update(projectSessions)
    .set(link === 'parent_session_id' ? { parentSessionId: parent.sessionId, baseRef } : { metadata: { spawned_by_session: parent.sessionId }, baseRef })
    .where(eq(projectSessions.sessionId, child.sessionId));
}

/** `session` started from `baseRef`, with no spawner. */
const startedFrom = (session: MintedSession, baseRef: string) =>
  db.update(projectSessions).set({ baseRef }).where(eq(projectSessions.sessionId, session.sessionId));

/** `session` opens a request from its branch into its session's base. */
const opensIntoItsBase = async (session: MintedSession) =>
  answer(await send('POST', '', session.secret, { title: 'Into its base', head_ref: session.branch }));

/** The create answer for a base branch that does not exist, with that branch read as `<ref>`. */
async function missingBaseAnswer(): Promise<{ status: number; body: string }> {
  const lost = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
  const missing = crypto.randomUUID();
  await startedFrom(lost, missing);
  world.providerPush(lost.branch, { 'notes/lost.md': 'lost\n' });
  const absent = await opensIntoItsBase(lost);
  return { status: absent.status, body: JSON.stringify(absent.body).replaceAll(missing, '<ref>') };
}

/** `session` opens a request into `baseRef`, its session's base, and gets the answer for a branch that does not exist. */
async function expectMissingBase(session: MintedSession, baseRef: string, absent: { status: number; body: string }): Promise<void> {
  const refused = await opensIntoItsBase(session);
  expect(refused.status, JSON.stringify(refused.body)).toBe(absent.status);
  expect(JSON.stringify(refused.body).replaceAll(baseRef, '<ref>')).toBe(absent.body);
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-ref-reach');
  // Session tokens read change requests: the agent holds project.gitops.read. Pushed before any session is minted.
  world.providerPush('main', { 'kortix.yaml': MANIFEST.replace('[project.gitops.push, project.config.automerge', '[project.gitops.read, project.gitops.push, project.config.automerge') });
});

afterAll(async () => {
  await world.remove();
});

describe('a session token opens the branches of its spawn ancestors, for its change requests', () => {
  let coordinator: MintedSession;
  let worker: MintedSession;
  beforeAll(async () => {
    // Private sessions of a person who does not manage the project.
    coordinator = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    worker = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(worker, coordinator, 'spawned_by_session', coordinator.branch);
    world.providerPush(coordinator.branch, { 'notes/coordinator.md': 'coordinator\n' });
  });

  test("a worker opens a request into its coordinator's branch (201), reads it (200) and lists it", async () => {
    world.providerPush(worker.branch, { 'notes/worker.md': 'worker\n' }, coordinator.branch);
    // No base_ref: the request targets the session's base, its coordinator's branch.
    const opened = await answer(await send('POST', '', worker.secret, { title: 'Into the coordinator', head_ref: worker.branch }));
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const { number, base_ref } = opened.body as { number: number; base_ref: string };
    expect(base_ref).toBe(coordinator.branch);
    const shown = await send('GET', `${number}`, worker.secret);
    expect(shown.status, await shown.clone().text()).toBe(200);
    expect(await listed(worker.secret)).toContain(number);
  });

  test("a worker's worker (spawned by the worker's box) opens the first coordinator's branch too", async () => {
    const grandchild = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(grandchild, worker, 'spawned_by_session', coordinator.branch);
    world.providerPush(grandchild.branch, { 'notes/grandchild.md': 'grandchild\n' }, coordinator.branch);
    const opened = await answer(await send('POST', '', grandchild.secret, { title: 'Two levels up', head_ref: grandchild.branch, base_ref: coordinator.branch }));
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  });

  test('a link set only by parent_session_id reaches nothing, at any level: the answer for a branch that does not exist', async () => {
    const absent = await missingBaseAnswer();
    // Level 1: linked to the coordinator only by parent_session_id.
    const child = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(child, coordinator, 'parent_session_id', coordinator.branch);
    // Level 2: spawned by `child`'s box. It reaches `child`, never the coordinator above the person-set link.
    const below = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(below, child, 'spawned_by_session', coordinator.branch);
    // Under a box link: linked to the worker only by parent_session_id, so neither the worker nor the coordinator.
    const offWorker = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(offWorker, worker, 'parent_session_id', coordinator.branch);
    for (const session of [child, below, offWorker]) {
      world.providerPush(session.branch, { [`notes/${session.sessionId}.md`]: 'linked\n' }, coordinator.branch);
      await expectMissingBase(session, coordinator.branch, absent);
    }
    // `below` opens a request into the branch of the session whose box spawned it (pushed by the loop).
    await startedFrom(below, child.branch);
    const reached = await opensIntoItsBase(below);
    expect(reached.status, JSON.stringify(reached.body)).toBe(201);
  });

  test("an ancestor moved into a private channel the worker's person is not in: the worker no longer opens its branch", async () => {
    const absent = await missingBaseAnswer();
    const late = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    await spawnedBy(late, coordinator, 'spawned_by_session', coordinator.branch);
    world.providerPush(late.branch, { 'notes/late.md': 'late\n' }, coordinator.branch);
    // The owner's private channel; the EDITOR is not a member.
    const [channel] = await db.insert(projectSpaces).values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      kind: 'channel',
      slug: 'ref-reach-ancestor',
      name: 'Ancestor channel',
      visibility: 'private',
      createdBy: world.OWNER,
    }).returning({ spaceId: projectSpaces.spaceId });
    await db.insert(projectSpaceMembers).values({ spaceId: channel!.spaceId, userId: world.OWNER, addedBy: world.OWNER });
    await db.update(projectSessions).set({ spaceId: channel!.spaceId }).where(eq(projectSessions.sessionId, coordinator.sessionId));
    bustSpaceAccess(world.project.project_id);
    try {
      await expectMissingBase(late, coordinator.branch, absent);
    } finally {
      await db.update(projectSessions).set({ spaceId: null }).where(eq(projectSessions.sessionId, coordinator.sessionId));
      bustSpaceAccess(world.project.project_id);
    }
    // Out of the channel again: the same request opens.
    const opened = await opensIntoItsBase(late);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  });

  test("a session token outside the chain: the missing-branch answer (400) on create, 404 on a request into the coordinator's branch", async () => {
    // Two sessions with no spawner, started from the coordinator's branch and from a branch that does not exist.
    const stranger = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    const lost = await world.session('builder', world.EDITOR, { branchIsSessionId: true });
    const missing = crypto.randomUUID();
    await startedFrom(stranger, coordinator.branch);
    await startedFrom(lost, missing);
    world.providerPush(stranger.branch, { 'notes/stranger.md': 'stranger\n' }, coordinator.branch);
    world.providerPush(lost.branch, { 'notes/lost.md': 'lost\n' });
    const absent = await answer(await send('POST', '', lost.secret, { title: 'Into its base', head_ref: lost.branch }));
    expect(absent.status, JSON.stringify(absent.body)).toBe(400);
    const refused = await answer(await send('POST', '', stranger.secret, { title: 'Into its base', head_ref: stranger.branch }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(absent.status);
    expect(JSON.stringify(refused.body).replaceAll(coordinator.branch, '<ref>')).toBe(JSON.stringify(absent.body).replaceAll(missing, '<ref>'));
    // A request of its own session into the coordinator's branch, written before the create refused it.
    const number = await insertRequest({ number: 201, headRef: stranger.branch, baseRef: coordinator.branch, createdBy: world.EDITOR, originSessionId: stranger.sessionId });
    const shown = await answer(await send('GET', `${number}`, stranger.secret));
    expect(shown.status, JSON.stringify(shown.body)).toBe(404);
    expect(await listed(stranger.secret)).not.toContain(number);
    // The same row, readable through the chain: the worker reads a request of its own into that branch.
    const own = await insertRequest({ number: 202, headRef: worker.branch, baseRef: coordinator.branch, createdBy: world.EDITOR, originSessionId: worker.sessionId });
    expect((await send('GET', `${own}`, worker.secret)).status).toBe(200);
  });
});

describe('a My Kortix session token merges a request into its own branch, named by its session id', () => {
  test('a person opens a request into the My Kortix branch; the My Kortix token reads and merges it (200)', async () => {
    const mine = await world.session('mykortix', world.MANAGER, { branchIsSessionId: true });
    world.providerPush(mine.branch, { 'notes/mine.md': 'mine\n' });
    const feature = `feature-${crypto.randomUUID().slice(0, 8)}`;
    world.providerPush(feature, { 'notes/feature.md': 'feature\n' }, mine.branch);
    const person = await world.personToken(world.MANAGER);
    const opened = await answer(await send('POST', '', person, { title: 'Into My Kortix', head_ref: feature, base_ref: mine.branch }));
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const { number } = opened.body as { number: number };
    const shown = await send('GET', `${number}`, mine.secret);
    expect(shown.status, await shown.clone().text()).toBe(200);
    const merged = await send('POST', `${number}/merge`, mine.secret, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect(world.tip(mine.branch)).toBe(world.tip(feature));
  });
});

describe('a Manager outside a private channel does not read a request on the branch of a session in that channel', () => {
  test('the list, GET, superseded_by, the inbox item and the Needs you count leave it out; the owner reads it', async () => {
    const manager = await world.personToken(world.MANAGER);
    const owner = await world.personToken(world.OWNER);
    const needsYou = async (token: string): Promise<number> => {
      const res = await app.request(`/v1/projects/${world.project.project_id}/review/summary`, { headers: { Authorization: `Bearer ${token}` } });
      const body = (await res.json()) as { needs_you_total: number };
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body.needs_you_total;
    };
    const inboxItem = async (number: number, token: string): Promise<number> =>
      (await app.request(`/v1/projects/${world.project.project_id}/review/items/cr:${(await world.row(number)).crId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })).status;

    // The owner's private channel; the Manager is not a member.
    const [channel] = await db.insert(projectSpaces).values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      kind: 'channel',
      slug: 'ref-reach-private',
      name: 'Private channel',
      visibility: 'private',
      createdBy: world.OWNER,
    }).returning({ spaceId: projectSpaces.spaceId });
    await db.insert(projectSpaceMembers).values({ spaceId: channel!.spaceId, userId: world.OWNER, addedBy: world.OWNER });
    const inChannel = await world.session('builder', world.OWNER, { branchIsSessionId: true });
    await db.update(projectSessions).set({ spaceId: channel!.spaceId }).where(eq(projectSessions.sessionId, inChannel.sessionId));
    bustSpaceAccess(world.project.project_id);
    world.providerPush(inChannel.branch, { 'notes/channel.md': 'channel\n' });
    world.providerPush('manager-revised', { 'notes/manager-revised.md': 'revised\n' });

    const [managerBefore, ownerBefore] = [await needsYou(manager), await needsYou(owner)];
    // Requests the Manager wrote, with no session: only the branch hides one.
    const hiddenNumber = await insertRequest({ number: 301, headRef: inChannel.branch, createdBy: world.MANAGER });
    const visibleNumber = await insertRequest({ number: 302, headRef: 'manager-revised', createdBy: world.MANAGER });
    const closed = await insertRequest({ number: 303, headRef: 'manager-revised', createdBy: world.MANAGER, status: 'closed' });
    const replacement = await insertRequest({ number: 304, headRef: 'manager-revised', baseRef: inChannel.branch, createdBy: world.MANAGER });

    expect(await listed(manager)).toEqual(expect.arrayContaining([visibleNumber, closed]));
    expect(await listed(manager)).not.toContain(hiddenNumber);
    expect(await listed(manager)).not.toContain(replacement);
    expect((await send('GET', `${hiddenNumber}`, manager)).status).toBe(404);
    expect(await inboxItem(hiddenNumber, manager)).toBe(404);
    const supersededFor = async (token: string) =>
      ((await (await send('GET', `${closed}`, token)).json()) as { change_request: { superseded_by: { number: number } | null } }).change_request.superseded_by;
    expect(await supersededFor(manager)).toBeNull();
    // Exact deltas: 302 counts for the Manager, 301 and 304 do not. A count that fails reads 0 and fails here too.
    expect((await needsYou(manager)) - managerBefore).toBe(1);

    expect(await listed(owner)).toEqual(expect.arrayContaining([hiddenNumber, visibleNumber, closed, replacement]));
    expect((await send('GET', `${hiddenNumber}`, owner)).status).toBe(200);
    expect(await inboxItem(hiddenNumber, owner)).toBe(200);
    expect(await supersededFor(owner)).toMatchObject({ number: replacement });
    expect((await needsYou(owner)) - ownerBefore).toBe(3);
  });
});
