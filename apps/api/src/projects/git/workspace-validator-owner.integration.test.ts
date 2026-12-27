import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, projects, projectSessions, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { runWithContext, setContextField } from '../../lib/request-context';
import { config } from '../../config';
import { projectBox } from './workspace-validator';

const accountId = '00000000-0000-4000-a000-000000005048';
const projectId = '00000000-0000-4000-b000-000000005048';
const owner = '00000000-0000-4000-a000-000000000001';
const colleague = '00000000-0000-4000-a000-000000000002';
const originalKey = config.PLATINUM_API_KEY;
const originalUrl = config.PLATINUM_API_URL;
const sessions = ['ses_validator_private', 'ses_validator_owned', 'ses_validator_stopped'];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through the db-suites lane');
  config.PLATINUM_API_KEY = 'synthetic-unused-key';
  config.PLATINUM_API_URL = 'https://example.test';
  await db.insert(accounts).values({ accountId, name: 'synthetic-validator' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic-validator', repoUrl: 'https://example.test/validator.git' });
  for (const [index, sessionId] of sessions.entries()) {
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: sessionId, createdBy: index === 0 ? colleague : owner });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId, projectId, provider: 'platinum', externalId: sessionId, status: index === 2 ? 'stopped' : 'active' });
  }
});
afterAll(async () => {
  config.PLATINUM_API_KEY = originalKey;
  config.PLATINUM_API_URL = originalUrl;
  await db.update(projectSessions).set({ metadata: { deletedAt: '2026-01-01T00:00:00Z' } }).where(eq(projectSessions.projectId, projectId));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

test('missing authentication never borrows a project sandbox', async () => {
  await expect(projectBox(projectId)).rejects.toThrow('no authenticated caller');
});

test('caller ownership and authenticated session jointly constrain the real SQL selection', async () => {
  await runWithContext('PUT', '/synthetic/config', async () => {
    setContextField('userId', owner);
    setContextField('authType', 'supabase');
    setContextField('authSessionId', 'synthetic-supabase-auth-session');
    // The colleague box was inserted first and is private. An unbound owner
    // can resolve their own active box, without executing a cloud command.
    expect(typeof (await projectBox(projectId)).exec).toBe('function');
    setContextField('authType', 'pat');
    for (const sessionId of [sessions[0], sessions[2], 'ses_validator_missing']) {
      setContextField('authSessionId', sessionId);
      await expect(projectBox(projectId)).rejects.toThrow('no running project sandbox');
    }
    setContextField('authSessionId', sessions[1]);
    expect(typeof (await projectBox(projectId)).exec).toBe('function');
    setContextField('userId', '00000000-0000-4000-a000-000000000003');
    setContextField('authSessionId', '');
    await expect(projectBox(projectId)).rejects.toThrow('no running project sandbox');
  });
});
