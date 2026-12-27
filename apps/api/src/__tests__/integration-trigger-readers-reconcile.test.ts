/**
 * Integration test (real local DB, real HTTP app): a run keeps the reader policy
 * its trigger had when it started. `POST …/triggers/session-readers/reconcile`
 * takes the members' read off the runs whose trigger no longer grants it, and
 * nothing else: agent readers, explicit shares and runs of a trigger that still
 * grants members stay.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, projectSessionGrants, projectSessions, projectTriggerRuntime, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { SYSTEM_ACTOR, assignRole } from '../iam/assignments';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { createServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const ownerId = crypto.randomUUID();
const memberId = crypto.randomUUID();
const observerSa = crypto.randomUUID();
const ids = {
  stale: crypto.randomUUID(),
  staleDeleted: crypto.randomUUID(),
  sharedWithAll: crypto.randomUUID(),
  sharedWithMember: crypto.randomUUID(),
  stillGranted: crypto.randomUUID(),
  removedTrigger: crypto.randomUUID(),
  elsewhere: crypto.randomUUID(),
  observer: crypto.randomUUID(),
};
const stamp = { humans: 'members', agents: ['observer'] };
const run = (slug: string) => ({ source: 'trigger:event', trigger_kind: 'git', trigger_slug: slug, trigger_session_readers: stamp });
const before = new Date('2026-01-02T03:04:05.000Z');

let project: SeededProject;
let other: SeededProject;
let owner = '';
let member = '';
let observer = '';
let automation = '';

beforeAll(async () => {
  project = await seedProject('trigger-readers-reconcile');
  other = await seedProject('trigger-readers-elsewhere');
  await insertIntoView(db, accountMembers, [
    { accountId: project.account_id, userId: ownerId, accountRole: 'owner' },
    { accountId: project.account_id, userId: memberId, accountRole: 'member' },
  ]);
  await db.insert(serviceAccounts).values({ serviceAccountId: observerSa, accountId: project.account_id, projectId: project.project_id, agentName: 'observer', name: 'Observer', secretHash: `h_${observerSa}`, publicPrefix: 'kortix_sa_synth' });
  await db.insert(projectTriggerRuntime).values([
    { projectId: project.project_id, slug: 'narrowed', scheduleSpec: { sessionReaders: { humans: 'none', agents: ['observer'] }, defaultSessionReaders: stamp } },
    { projectId: project.project_id, slug: 'inherits', scheduleSpec: { defaultSessionReaders: stamp } },
    { projectId: other.project_id, slug: 'narrowed', scheduleSpec: { sessionReaders: { humans: 'none', agents: [] } } },
  ]);
  const base = { accountId: project.account_id, projectId: project.project_id, createdBy: observerSa, status: 'stopped' as const, updatedAt: before };
  await db.insert(projectSessions).values([
    { ...base, sessionId: ids.stale, branchName: ids.stale, visibility: 'private', metadata: run('narrowed') },
    { ...base, sessionId: ids.staleDeleted, branchName: ids.staleDeleted, visibility: 'private', metadata: { ...run('narrowed'), deletedAt: before.toISOString() } },
    { ...base, sessionId: ids.sharedWithAll, branchName: ids.sharedWithAll, visibility: 'project', metadata: run('narrowed') },
    { ...base, sessionId: ids.sharedWithMember, branchName: ids.sharedWithMember, visibility: 'restricted', metadata: run('narrowed') },
    { ...base, sessionId: ids.stillGranted, branchName: ids.stillGranted, visibility: 'private', metadata: run('inherits') },
    { ...base, sessionId: ids.removedTrigger, branchName: ids.removedTrigger, visibility: 'private', metadata: run('removed') },
    { ...base, sessionId: ids.observer, branchName: ids.observer, createdBy: ownerId, visibility: 'private', agentName: 'observer', metadata: {} },
    { ...base, accountId: other.account_id, projectId: other.project_id, sessionId: ids.elsewhere, branchName: ids.elsewhere, createdBy: null, visibility: 'private', metadata: run('narrowed') },
  ]);
  await db.insert(projectSessionGrants).values({ sessionId: ids.sharedWithMember, principalType: 'member', principalId: memberId });
  // A session token signs in only while its session has a live sandbox row.
  await db.insert(sessionSandboxes).values({ sandboxId: ids.observer, sessionId: ids.observer, accountId: project.account_id, projectId: project.project_id, status: 'active' });
  owner = (await createAccountToken({ accountId: project.account_id, userId: ownerId, name: 'Owner' })).secretKey;
  member = (await createAccountToken({ accountId: project.account_id, userId: memberId, name: 'Member' })).secretKey;
  observer = (await createAccountToken({ accountId: project.account_id, userId: ownerId, projectId: project.project_id, sessionId: ids.observer, name: 'Observer session', agentGrant: { agent: 'observer', permissions: 'all', connectors: 'all', env: 'all' }, serviceAccountId: observerSa })).secretKey;
  const key = await createServiceAccount({ accountId: project.account_id, name: 'Automation key', createdBy: ownerId });
  automation = key.secret;
  await assignRole(SYSTEM_ACTOR, project.account_id, { principal: { type: 'service_account', id: key.serviceAccountId }, roleKey: 'manager', scope: { type: 'project', id: project.project_id }, source: 'seed' });
}, 30_000);

afterAll(async () => { await removeSeeded([project, other].filter(Boolean)); });

const request = (token: string, path: string, body?: object) =>
  app.request(`/v1/workspaces/${project.project_id}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const reconcile = (token: string, body: object) => request(token, '/triggers/session-readers/reconcile', body);
const status = async (token: string, sessionId: string) => (await request(token, `/sessions/${sessionId}`)).status;
const listed = async (token: string) => {
  const body = await (await request(token, '/sessions')).json();
  const rows: Array<{ session_id: string }> = Array.isArray(body) ? body : body.sessions;
  return rows.map((row) => row.session_id);
};
const stored = async (sessionId: string) => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0];
const readers = async (sessionId: string) => (await stored(sessionId))?.metadata?.trigger_session_readers;

describe('reconcile the reader policy of existing trigger runs', () => {
  test('before: a member lists and reads the run, and the answer names the extra readers', async () => {
    expect(await listed(member)).toContain(ids.stale);
    const read = await request(member, `/sessions/${ids.stale}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ visibility: 'private', trigger_readers: stamp });
  });

  test('a member may not run it', async () => {
    expect((await reconcile(member, { dry_run: false })).status).toBe(403);
    expect(await readers(ids.stale)).toEqual(stamp);
  });

  test('dry_run must be stated: a missing or mistyped one never writes', async () => {
    for (const body of [{}, { dry_run: 'true' }]) expect((await reconcile(owner, body)).status).toBe(400);
    expect(await readers(ids.stale)).toEqual(stamp);
  });

  test('dry_run counts the runs per trigger and changes nothing', async () => {
    const preview = await reconcile(owner, { dry_run: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ dry_run: true, sessions: 5, triggers: [{ slug: 'narrowed', sessions: 4 }, { slug: 'removed', sessions: 1 }] });
    expect(await readers(ids.stale)).toEqual(stamp);
    expect(await status(member, ids.stale)).toBe(200);
  });

  test('an agent or a service account may preview, and only a person applies: it cannot be undone', async () => {
    for (const machine of [observer, automation]) {
      expect((await reconcile(machine, { dry_run: true })).status).toBe(200);
      const refused = await reconcile(machine, { dry_run: false });
      expect(refused.status).toBe(403);
      expect((await refused.json()).code).toBe('session_readers_person_only');
    }
    expect(await readers(ids.stale)).toEqual(stamp);
  });

  test('members lose the stale runs; the named agent, explicit shares and other triggers keep theirs', async () => {
    const applied = await reconcile(owner, { dry_run: false });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ dry_run: false, sessions: 5, triggers: [{ slug: 'narrowed', sessions: 4 }, { slug: 'removed', sessions: 1 }] });

    for (const id of [ids.stale, ids.removedTrigger]) expect(await status(member, id)).toBe(404);
    for (const id of [ids.sharedWithAll, ids.sharedWithMember, ids.stillGranted]) expect(await status(member, id)).toBe(200);
    expect((await listed(member)).sort()).toEqual([ids.sharedWithAll, ids.sharedWithMember, ids.stillGranted].sort());

    const agentRead = await request(observer, `/sessions/${ids.stale}`);
    expect(agentRead.status).toBe(200);
    expect(await agentRead.json()).toMatchObject({ trigger_readers: { humans: 'none', agents: ['observer'] } });
    expect(await listed(observer)).toContain(ids.stale);

    // A restored run must not bring the members back.
    expect(await readers(ids.staleDeleted)).toEqual({ humans: 'none', agents: ['observer'] });
    // Same trigger slug in another workspace: untouched.
    expect(await readers(ids.elsewhere)).toEqual(stamp);
    // Old runs keep their place in the session list.
    expect((await stored(ids.stale))?.updatedAt).toEqual(before);
  });

  test('a second run finds nothing to change', async () => {
    expect(await (await reconcile(owner, { dry_run: false })).json()).toEqual({ dry_run: false, sessions: 0, triggers: [] });
  });
});
