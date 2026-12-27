/**
 * Integration test (real Postgres, the real routes): a session a composer
 * creates with its first prompt in the create (`pending_prompt`) gets its
 * stored title, though the box takes that prompt at boot (`boot-claim.ts`) and
 * no proxied or drained prompt ever follows.
 *
 * No title model can answer here, so each title is the prompt excerpt the
 * generator falls back to. The box, the model catalog and the sandbox callback
 * probe are stubbed: this stack has no cloud, no model key and a loopback URL.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as realCatalog from '../llm-gateway/models/servable-catalog';
import * as realSandbox from '../platform/services/session-sandbox';
import * as realProbe from '../projects/lib/session-callback-probe';

mock.module('../llm-gateway/models/servable-catalog', () => ({ ...realCatalog, servableProjectCatalog: async () => ({ models: { 'kortix/probe': {} } }) }));
mock.module('../projects/lib/session-callback-probe', () => ({ ...realProbe, sandboxCallbackUnreachableReason: () => null, sandboxCallbackDeadTunnelReason: async () => null }));
mock.module('../platform/services/session-sandbox', () => ({ ...realSandbox, provisionSessionSandbox: async () => {} }));

const { eq, sql } = await import('drizzle-orm');
const { projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { claimBootPrompt } = await import('../projects/session-lifecycle/boot-claim');
const { createAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { seedProject } = await import('./helpers/integration-fixtures');
const { MERGE_GRANT, call, person } = await import('./helpers/project-folder-follow');

const PROMPT = 'Compare the March and April invoice totals';
const repo = mkdtempSync(join(tmpdir(), 'kortix-composer-title-'));
let w: { accountId: string; projectId: string };
let launcher: Awaited<ReturnType<typeof person>>;

beforeAll(async () => {
  // The project's git upstream: the create reads its agents from kortix.yaml.
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@example.test', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'kortix.yaml'), 'default_agent: helper\nagents:\n  helper: {}\n');
  git('add', 'kortix.yaml');
  git('commit', '-q', '-m', 'one agent');
  const { account_id, project_id } = await seedProject('composer-title');
  await db.update(projects).set({ repoUrl: repo }).where(eq(projects.projectId, project_id));
  w = { accountId: account_id, projectId: project_id };
  launcher = await person(w, 'launcher', { accountRole: 'owner' });
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** A composer's create whose box took the first prompt at boot, as `POST …/sessions` and the box leave it. */
async function bootedComposerSession(body: Record<string, unknown> = {}) {
  const sessions = `/v1/workspaces/${w.projectId}/sessions`;
  const res = await call(launcher.key, 'POST', sessions, {
    agent_name: 'helper',
    pending_prompt: { text: PROMPT, agent: 'helper', model: null, variant: null, attachment_names: [] },
    ...body,
  });
  const created = (await res.json()) as { session_id: string };
  expect({ status: res.status, created }).toMatchObject({ status: 201 });
  const sessionId = created.session_id;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: `sbx-title-${sessionId.slice(0, 8)}`, status: 'active' });
  const claim = await claimBootPrompt({ sessionId, sandboxId: sessionId, projectId: w.projectId, agentName: 'helper' });
  if (!claim) throw new Error('the box took no prompt at boot');
  expect(claim.prompt).toBe(PROMPT);

  const read = async () => (await (await call(launcher.key, 'GET', `${sessions}/${sessionId}`)).json()) as { name: string | null };
  /** The title once the fire-and-forget write landed; null when none came in 3 s. */
  const title = async () => {
    for (let i = 0; i < 30; i += 1) {
      const { name } = await read();
      if (name) return name;
      await Bun.sleep(100);
    }
    return null;
  };
  /** The box's report that the turn ended. */
  const endTurn = async () => {
    const { secretKey } = await createAccountToken({
      accountId: w.accountId, userId: launcher.userId, projectId: w.projectId, sessionId,
      name: `Session ${sessionId.slice(0, 8)}`, agentGrant: MERGE_GRANT, onBehalfOfUserId: launcher.userId,
    });
    const ended = await call(secretKey, 'POST', `/v1/projects/${w.projectId}/turn-stream`, {
      session_id: sessionId, kind: 'turn_end', status: 'idle', turn_message_id: claim.messageId,
    });
    expect({ status: ended.status, text: await ended.text() }).toMatchObject({ status: 200 });
  };
  const listed = async () => {
    const list = (await (await call(launcher.key, 'GET', sessions)).json()) as Array<{ session_id: string; name: string | null }>;
    return list.find((row) => row.session_id === sessionId)?.name;
  };
  return { sessionId, title, listed, read, endTurn };
}

test('the session is titled from the first prompt the box took at boot; the list and the detail read agree', async () => {
  const s = await bootedComposerSession();
  expect(await s.title()).toBe(PROMPT);
  expect(await s.listed()).toBe(PROMPT);
});

test('a title the create lost is written when the turn ends', async () => {
  const s = await bootedComposerSession();
  await s.title();
  // The API process that ran the create stopped before its title write.
  await db
    .update(projectSessions)
    .set({ metadata: sql`${projectSessions.metadata} - 'name' - 'title_fallback_attempts'` })
    .where(eq(projectSessions.sessionId, s.sessionId));
  expect((await s.read()).name).toBeNull();

  await s.endTurn();
  expect(await s.title()).toBe(PROMPT);
});

test('a name the person chose at create stays, through the turn end', async () => {
  const s = await bootedComposerSession({ name: 'Q2 invoices' });
  await s.endTurn();
  await Bun.sleep(300);
  expect(await s.read()).toMatchObject({ name: 'Q2 invoices', custom_name: 'Q2 invoices' });
  expect(await s.listed()).toBe('Q2 invoices');
});
