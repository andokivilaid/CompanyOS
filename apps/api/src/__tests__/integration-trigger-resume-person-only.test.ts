/**
 * Integration test (real PostgreSQL, the real app and auth middleware): only a
 * person lifts a trigger pause. An agent's session credential reaches both
 * pause routes (it authenticates as the person who launched it), so each
 * route refuses it a resume: `PATCH …/triggers/activation {paused:false}` and
 * `PATCH /accounts/:id/automations {paused:false}` → 403
 * `resume_person_only`, and the switch stays on. Pausing stays open to it
 * (it only stops fires). The same person's own token resumes both.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accountTokens, projectSessions, sessionSandboxes } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { app } from '../index';
import { readAccountAutomationPause } from '../accounts/automation-pause';
import { clearAuthorizeCaches } from '../iam/authorize';
import { triggersPausedForProject } from '../projects/lib/trigger-scheduler-state';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { insertIntoView } from './helpers/compat-views';
import { type SeededProject, removeSeeded, seedProject, seedSession } from './helpers/integration-fixtures';

const OWNER = crypto.randomUUID();
let project: SeededProject;
const tokens = { agent: '', person: '' };
const sessions: string[] = [];

function request(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const activation = () => `/v1/projects/${project.project_id}/triggers/activation`;
const automations = () => `/v1/accounts/${project.account_id}/automations`;
const projectPaused = async () => {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, project.project_id));
  return triggersPausedForProject(row?.metadata);
};

beforeAll(async () => {
  project = await seedProject('resume-person-only');
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: OWNER, accountRole: 'owner' });
  const sessionId = await seedSession(project, OWNER);
  // A session token holds only while its sandbox does.
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    status: 'active',
    externalId: `resume-person-only-${sessionId.slice(0, 8)}`,
  });
  sessions.push(sessionId);
  // A session that borrows its launcher's authority: the owner's own rights, as an agent.
  tokens.agent = (
    await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, sessionId, name: 'agent', agentGrant: { agent: 'meta', permissions: 'all', connectors: 'all' } as never })
  ).secretKey;
  tokens.person = (await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, name: 'person', agentGrant: null })).secretKey;
  clearAuthorizeCaches();
});

afterAll(async () => {
  await db.delete(accountTokens).where(eq(accountTokens.projectId, project.project_id));
  await db.update(projectSessions).set({ metadata: { deletedAt: 'cleanup' } }).where(inArray(projectSessions.sessionId, sessions));
  await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, sessions));
  await db.delete(projectSessions).where(inArray(projectSessions.sessionId, sessions));
  await removeSeeded([project]);
});

describe('the project pause', () => {
  test("the agent's credential may pause, may not resume (403 resume_person_only); the person resumes", async () => {
    const paused = await request('PATCH', activation(), tokens.agent, { paused: true });
    expect(paused.status).toBe(200);
    expect(await projectPaused()).toBe(true);

    const refused = await request('PATCH', activation(), tokens.agent, { paused: false });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'resume_person_only' });
    expect(await projectPaused()).toBe(true);

    expect((await request('PATCH', activation(), tokens.person, { paused: false })).status).toBe(200);
    expect(await projectPaused()).toBe(false);
  });
});

describe('the account pause', () => {
  test("the agent's credential reaches the account route: it may pause, may not resume, and reads can_change false", async () => {
    const paused = await request('PATCH', automations(), tokens.agent, { paused: true });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ paused: true, can_change: false });

    const refused = await request('PATCH', automations(), tokens.agent, { paused: false });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'resume_person_only' });
    expect(await readAccountAutomationPause(project.account_id)).not.toBeNull();

    expect(await (await request('GET', automations(), tokens.agent)).json()).toMatchObject({ paused: true, can_change: false });
    expect(await (await request('GET', automations(), tokens.person)).json()).toMatchObject({ paused: true, can_change: true });

    const resumed = await request('PATCH', automations(), tokens.person, { paused: false });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ paused: false, can_change: true });
  });
});
