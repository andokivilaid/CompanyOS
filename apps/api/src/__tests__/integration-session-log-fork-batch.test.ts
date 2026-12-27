import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createDb, accountMembers, projects, projectSessions, sessionLogs, sessionLogThreads, sessionLogMessages } from '@kortix/db';
import { asc, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { copySessionLog } from '../projects/session-log-fork';
import { sessionLogContentHash } from '../projects/session-log-ingest';
import { localTestDatabaseUrl, seedProject, seedSession, removeSeeded, type SeededProject } from './helpers/integration-fixtures';

let inserts = 0;
const observed = createDb(localTestDatabaseUrl(), {
  max: 1,
  debug: (_connection, query) => { if (/insert into .*session_log_messages/i.test(query)) inserts++; },
});
let project: SeededProject;
const at = new Date('2026-01-01T00:00:00Z');
beforeAll(async () => { project = await seedProject('synthetic-batch-fork'); });
afterAll(async () => { await removeSeeded([project]); await observed.$client.end(); });

async function source(count: number, scope = project, owner = crypto.randomUUID()) {
  const id = await seedSession(scope, owner);
  await db.insert(sessionLogs).values({ sessionId: id, projectId: scope.project_id, accountId: scope.account_id, v: 1, generation: 7, harnessCurrent: 'pi', restoreGrade: 'full', journalSeenAt: at, record: { session_id: id, title: 'Synthetic history' } });
  await db.insert(sessionLogThreads).values([
    { sessionId: id, threadId: 'root', v: 1, record: { thread_id: 'root', parent_thread_id: null } },
    { sessionId: id, threadId: 'child', parentThreadId: 'root', v: 1, record: { thread_id: 'child', parent_thread_id: 'root' } },
  ]);
  const rows = Array.from({ length: count }, (_, i) => ({
    sessionId: id, messageId: `message-${i}`, threadId: i % 2 ? 'child' : 'root', seq: i + 1,
    role: i % 2 ? 'assistant' : 'user', kind: 'message', inContext: i % 3 !== 0,
    createdAt: at, updatedAt: at, v: 1, producer: { model: 'synthetic' }, generation: 7, rev: 1700000000000000 + i,
    contentHash: 'old-hash', deletedAt: i % 7 === 0 ? at : null,
    toolInputOrder: [{ z: 0, a: 0 }],
    record: { message_id: `message-${i}`, blocks: [{ type: 'text', text: `row ${i} — \\"quoted\\"` }, { type: 'tool_call', input: { z: i, a: 'value' } }] },
  }));
  if (rows.length) await db.insert(sessionLogMessages).values(rows);
  return { id, rows };
}

async function copy(sourceId: string, destination: string) {
  inserts = 0;
  await observed.transaction(tx => copySessionLog(tx, { sourceId, sessionId: destination, projectId: project.project_id, accountId: project.account_id }));
  return inserts;
}

test.each([0, 1, 200, 201, 401])('fork of %i rows preserves every column, tombstone, thread and input-key order', async count => {
  const { id, rows } = await source(count);
  const destination = await seedSession(project, crypto.randomUUID());
  await copy(id, destination);
  const order = asc(sessionLogMessages.seq);
  const original = await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, id)).orderBy(order);
  const copied = await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, destination)).orderBy(order);
  expect(original).toHaveLength(rows.length);
  expect(copied).toEqual(original.map(row => ({ ...row, sessionId: destination, generation: 0, contentHash: sessionLogContentHash(row.record) })));
  expect(await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, id)).orderBy(order)).toEqual(original);
  const threads = await db.select().from(sessionLogThreads).where(eq(sessionLogThreads.sessionId, destination));
  expect(threads.map(row => row.threadId).sort()).toEqual(['child', 'root']);
  const [log] = await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, destination));
  expect(log?.generation).toBe(0);
  expect(log?.journalSeenAt).toBeNull();
  expect(log?.record).toEqual({ session_id: destination, title: 'Synthetic history (fork)' });
});

test('long histories use bounded multi-row inserts rather than a roundtrip for every row', async () => {
  const { id } = await source(401);
  const destination = await seedSession(project, crypto.randomUUID());
  expect(await copy(id, destination)).toBe(3);
});

test('a failure after copy rolls back all destination history without changing the source', async () => {
  const { id } = await source(401);
  const destination = crypto.randomUUID();
  const original = await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, id)).orderBy(asc(sessionLogMessages.seq));
  await expect(observed.transaction(async tx => {
    await tx.insert(projectSessions).values({ sessionId: destination, projectId: project.project_id, accountId: project.account_id, branchName: destination });
    await copySessionLog(tx, { sourceId: id, sessionId: destination, projectId: project.project_id, accountId: project.account_id });
    throw new Error('synthetic transaction abort');
  })).rejects.toThrow('synthetic transaction abort');
  expect(await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, destination))).toHaveLength(0);
  expect(await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, destination))).toHaveLength(0);
  expect(await db.select().from(projectSessions).where(eq(projectSessions.sessionId, destination))).toHaveLength(0);
  expect(await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, id)).orderBy(asc(sessionLogMessages.seq))).toEqual(original);
});

test('authenticated HTTP fork copies complete multi-batch history and returns its independent session', async () => {
  const { config } = await import('../config');
  const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
  const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
  const { insertIntoView } = await import('./helpers/compat-views');
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { app } = await import('../index');
  const manifest = 'default_agent: worker\nagents:\n  worker:\n    run: echo synthetic\n';
  const upstream = createLocalGitUpstream('synthetic-fork-http', { 'kortix.yaml': manifest });
  const fake = fakePlatinum();
  const callback = config.KORTIX_URL;
  const owner = crypto.randomUUID();
  let scope: SeededProject | undefined;
  fake.install();
  config.KORTIX_URL = 'https://api.example.test';
  try {
    const w = await workspaceWithVolume(fake, 'synthetic-fork-http', { vc_00000000000000000000000001: { 'kortix.yaml': manifest } });
    const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
    expect(row).toBeDefined();
    if (!row) throw new Error('synthetic workspace missing');
    scope = { project_id: w.projectId, account_id: row.accountId };
    await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: true, program_agents: true } } }).where(eq(projects.projectId, w.projectId));
    await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${owner}::uuid, ${`fork-${owner}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    await insertIntoView(db, accountMembers, { userId: owner, accountId: row.accountId, accountRole: 'owner' });
    const token = (await createAccountToken({ accountId: row.accountId, userId: owner, name: 'synthetic-fork-http' })).secretKey;
    const seeded = await source(401, scope, owner);
    const response = await app.request(`/v1/projects/${w.projectId}/sessions`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ fork_from_session_id: seeded.id }) });
    const answer = await response.json();
    expect({ status: response.status, answer }).toMatchObject({ status: 201 });
    expect(answer.session_id).toBeString();
    expect(answer.session_id).not.toBe(seeded.id);
    const before = await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, seeded.id)).orderBy(asc(sessionLogMessages.seq));
    const after = await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, answer.session_id)).orderBy(asc(sessionLogMessages.seq));
    expect(after).toEqual(before.map(message => ({ ...message, sessionId: answer.session_id, generation: 0, contentHash: sessionLogContentHash(message.record) })));
  } finally {
    config.KORTIX_URL = callback;
    fake.uninstall();
    upstream.remove();
    if (scope) await removeSeeded([scope]);
    await db.execute(sql`DELETE FROM auth.users WHERE id = ${owner}::uuid`);
  }
});

test('a database failure in a later batch rolls back the rows inserted by earlier batches', async () => {
  const { id } = await source(401);
  const destination = crypto.randomUUID();
  await db.execute(sql`CREATE FUNCTION kortix.synthetic_fork_batch_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.session_id = current_setting('kortix.synthetic_fork_destination', true) AND NEW.seq > 200 THEN RAISE EXCEPTION 'synthetic later batch failure'; END IF; RETURN NEW; END $$`);
  await db.execute(sql`CREATE TRIGGER synthetic_fork_batch_failure BEFORE INSERT ON kortix.session_log_messages FOR EACH ROW EXECUTE FUNCTION kortix.synthetic_fork_batch_failure()`);
  try {
    await expect(observed.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('kortix.synthetic_fork_destination', ${destination}, true)`);
      await tx.insert(projectSessions).values({ sessionId: destination, projectId: project.project_id, accountId: project.account_id, branchName: destination });
      await copySessionLog(tx, { sourceId: id, sessionId: destination, projectId: project.project_id, accountId: project.account_id });
    })).rejects.toMatchObject({ cause: { message: 'synthetic later batch failure' } });
    expect(await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, destination))).toHaveLength(0);
    expect(await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, destination))).toHaveLength(0);
    expect(await db.select().from(sessionLogThreads).where(eq(sessionLogThreads.sessionId, destination))).toHaveLength(0);
    expect(await db.select().from(projectSessions).where(eq(projectSessions.sessionId, destination))).toHaveLength(0);
    expect(await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, id))).toHaveLength(401);
  } finally {
    await db.execute(sql`DROP TRIGGER synthetic_fork_batch_failure ON kortix.session_log_messages`);
    await db.execute(sql`DROP FUNCTION kortix.synthetic_fork_batch_failure()`);
  }
});
