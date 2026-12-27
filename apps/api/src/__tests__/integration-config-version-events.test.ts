/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a new config volume version runs what a
 * git merge runs (Config Volume Plan P4.5).
 *
 * - A held change's merge wakes the goal its origin session works on and
 *   writes one `change_request.merged` event: a goal that waits on a config
 *   change wakes when a person merges it.
 * - A saved version that changes kortix.yaml reconciles the connectors from
 *   it, with no sweep.
 * - Builds are bounded: past the versions of a project that start builds in
 *   a window, a version starts none, and still reconciles the connectors.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { and, eq, sql } = await import('drizzle-orm');
const { connectors, projectGoals, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { listEvents } = await import('../events/log');
const { setGoalEffectsForTests } = await import('../projects/goals/effects');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { logger } = await import('../lib/logger');
const { VERSION_BUILDS_PER_PROJECT } = await import('../projects/lib/config-version-effects');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-version-events');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-events-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
/** The goal wake prompts, as the goal effects queue them. */
const prompts: Array<{ sessionId: string; key: string; text: string }> = [];

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-version-events.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
  setGoalEffectsForTests({
    async queuePrompt(input) {
      if (!prompts.some((p) => p.key === input.key)) prompts.push({ sessionId: input.sessionId, key: input.key, text: input.text });
      return true;
    },
  });
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
  prompts.length = 0;
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  setGoalEffectsForTests(null);
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

/** What an agent session needs to reach the config version routes and write an agent's prompt file. */
const SESSION_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write'];
const configPath = (w: Workspace, rest: string) => `/v1/workspaces/${w.projectId}/config${rest}`;

/** Waits until `done()` holds, at most `ms` of real time: the steps after a merge or a save run after the answer. */
async function until(done: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not done within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** An active goal on `w` whose owner session is `sessionId`, created by `userId`. Synthetic folder and drive. */
async function activeGoalOf(w: Workspace, sessionId: string, userId: string): Promise<string> {
  const goalId = crypto.randomUUID();
  await db.insert(projectGoals).values({
    goalId,
    projectId: w.projectId,
    accountId: w.accountId,
    title: 'Ship the synthetic config change',
    state: 'active',
    createdByUserId: userId,
    driveId: crypto.randomUUID(),
    folder: `/Users/synthetic/Goals/${goalId.slice(0, 8)}`,
    boxFolder: `/drives/me/Goals/${goalId.slice(0, 8)}`,
    slug: goalId.slice(0, 8),
    ownerSessionId: sessionId,
  });
  return goalId;
}

describe('a held change merges', () => {
  test('a goal waits on a config change and wakes: the person merges its session\'s held change, the goal\'s owner session gets one wake prompt, and the workspace logs one change_request.merged naming the version', async () => {
    const { w, writers } = await fx.served();
    await db
      .update(projects)
      .set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental,goals}', 'true'::jsonb)` })
      .where(eq(projects.projectId, w.projectId));
    const session = await fx.agentSession(w, writers.ownerId, SESSION_GRANT);
    const goalId = await activeGoalOf(w, session.sessionId, writers.ownerId);

    const held = await call(session.bearer, 'POST', configPath(w, '/changes'), {
      files: [{ path: 'agents/worker.md', content: 'Synthetic worker prompt.\n' }],
      removes: [],
      base: fx.headOf(w),
      message: 'synthetic: the goal needs this prompt',
    });
    expect(held).toMatchObject({ status: 202, body: { held: true } });
    const { cr_id: crId, number } = held.body.change_request as { cr_id: string; number: number };
    expect(prompts).toEqual([]);

    const merged = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merged.status).toBe(200);
    const version = (merged.body.merge as { merge_commit_sha: string }).merge_commit_sha;
    expect(version).toBe(fx.headOf(w));
    expect(fx.fileAtHead(w, 'agents/worker.md')).toBe('Synthetic worker prompt.\n');

    const key = `goal-event:${goalId}:change_request:${number}`;
    await until(() => prompts.some((p) => p.key === key));
    const woken = prompts.filter((p) => p.key === key);
    expect(woken).toHaveLength(1);
    expect(woken[0]!.sessionId).toBe(session.sessionId);
    expect(woken[0]!.text).toContain(`Change request #${number} merged.`);

    const mergedEvents = async () => listEvents(w.projectId, { types: ['change_request.merged'], subject: `cr:${number}`, audiences: 'all' });
    await until(async () => (await mergedEvents()).length > 0);
    const events = await mergedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ cr_id: crId, number, merge_commit_sha: version });
  });
});

describe('a version is saved', () => {
  test('a person saves kortix.yaml with one more connector: the connector is reconciled from the new version with no sweep', async () => {
    const { w } = await fx.served();
    const slugsOf = async () =>
      (await db.select({ slug: connectors.slug }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, 'extra-conn')))).map((row) => row.slug);
    expect(await slugsOf()).toEqual([]);

    const withConnector = `${ROSTER}  - slug: extra-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n`;
    const saved = await call(w, 'POST', configPath(w, '/changes'), {
      files: [{ path: 'kortix.yaml', content: withConnector }],
      removes: [],
      base: fx.headOf(w),
      message: 'synthetic: one more connector',
    });
    expect(saved).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(withConnector);

    await until(async () => (await slugsOf()).length > 0);
    expect(await slugsOf()).toEqual(['extra-conn']);
  });

  test('builds are bounded: one save more than the versions that start builds in a window starts none, and every save still reconciles its connector', async () => {
    const { w } = await fx.served();
    const saves = VERSION_BUILDS_PER_PROJECT.limit + 1;
    const info = spyOn(logger, 'info');
    try {
      for (let i = 1; i <= saves; i++) {
        const content = `${ROSTER}  - slug: extra-conn-${i}\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n`;
        const saved = await call(w, 'POST', configPath(w, '/changes'), { files: [{ path: 'kortix.yaml', content }], removes: [], base: fx.headOf(w), message: `synthetic: save ${i}` });
        expect(saved.status).toBe(200);
      }
      const last = async () => (await db.select({ slug: connectors.slug }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, `extra-conn-${saves}`)))).length;
      await until(async () => (await last()) > 0);
      const noBuild = () => info.mock.calls.filter(([line, fields]) => String(line).includes('starts no build') && (fields as { projectId?: string } | undefined)?.projectId === w.projectId);
      await until(() => noBuild().length > 0);
      expect(noBuild()).toHaveLength(1);
    } finally {
      info.mockRestore();
    }
  });
});
