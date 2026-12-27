/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the held answer of each config writer
 * route on a workspace served from its config volume (Config Volume Plan
 * P4.4), and the route checks the write path does not repeat.
 *
 * - The account rename, the project rename, a connector rename and App
 *   create answer an agent's held change with 202 and the held fields
 *   (`held`, `change_request`, `message`), never `error` or `code`, and save
 *   nothing. One session's writes share one change request, and its
 *   kortix.yaml carries each of them.
 * - The trigger source check, the trigger handler-agent check and the scope
 *   route's `policy_sets` check hold an agent session's change for a person,
 *   as the checks the write path repeats do. A person keeps the 403, and so
 *   does an agent whose change holds nothing (it equals the config).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-writers');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldw-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-writers.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

type HeldBody = { held?: boolean; change_request?: { cr_id: string; number: number }; message?: string; error?: unknown; code?: unknown };

/** The answer of a held write: 202, the held fields, no `error` and no `code`. */
function expectHeld(r: { status: number; body: Record<string, unknown> }, crId?: string) {
  expect(r.status).toBe(202);
  const body = r.body as HeldBody;
  expect(body.held).toBe(true);
  expect(body.message).toContain(`change request #${body.change_request!.number}`);
  if (crId) expect(body.change_request!.cr_id).toBe(crId);
  expect(body.error).toBeUndefined();
  expect(body.code).toBeUndefined();
  return body.change_request!;
}

describe('every writer answers a held change with 202 and the held fields', () => {
  test('an agent session renames the account of its only workspace: 202 held, no error or code, nothing saved, a change request open', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['account.write', 'project.settings.write']);
    const base = fx.headOf(w);
    const [before] = await db.select({ name: projects.name }).from(projects).where(eq(projects.projectId, w.projectId));

    const r = await call(bearer, 'PATCH', `/v1/accounts/${w.accountId}`, { name: 'Synthetic Renamed' });
    const cr = expectHeld(r);
    expect(fx.headOf(w)).toBe(base);
    const [after] = await db.select({ name: projects.name }).from(projects).where(eq(projects.projectId, w.projectId));
    expect(after!.name).toBe(before!.name);
    const rows = await fx.requestsOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ crId: cr.cr_id, status: 'open' });
    expect((await fx.heldFiles(cr.cr_id)).find((f) => f.path === 'kortix.yaml')!.content).toContain('Synthetic Renamed');
  });

  test('the project rename, connector rename and App create of one agent session: 202 each, no error or code, one change request whose kortix.yaml holds all three; nothing saved', async () => {
    const { w, writers } = await fx.served();
    // A person adds the connector: an agent may not add a server nobody approved (`custom_connector_needs_human`).
    const added = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } });
    expect(added.status).toBe(200);
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.settings.write', 'project.connector.write', 'project.app.write']);
    const base = fx.headOf(w);

    const renamed = await call(bearer, 'PATCH', `/v1/projects/${w.projectId}`, { name: 'Synthetic Renamed' });
    const cr = expectHeld(renamed);
    const connector = await call(bearer, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/side-two/name`, { name: 'Side Two Renamed' });
    expectHeld(connector, cr.cr_id);
    const app = await call(bearer, 'POST', `/v1/projects/${w.projectId}/apps`, { slug: 'web', name: 'Web', cpu: 2 });
    expectHeld(app, cr.cr_id);

    expect(fx.headOf(w)).toBe(base);
    expect(await fx.requestsOf(w)).toHaveLength(1);
    const held = parseYaml((await fx.heldFiles(cr.cr_id)).find((f) => f.path === 'kortix.yaml')!.content!) as {
      project?: { name?: string };
      connectors?: Array<{ slug: string; name?: string }>;
      apps?: Record<string, { resources?: { cpu?: number } }>;
    };
    expect(held.project?.name).toBe('Synthetic Renamed');
    expect((held.connectors ?? []).find((c) => c.slug === 'side-two')?.name).toBe('Side Two Renamed');
    expect(held.apps?.web?.resources?.cpu).toBe(2);
    const listed = await call(w, 'GET', `/v1/projects/${w.projectId}/apps`);
    expect(JSON.stringify(listed.body)).not.toContain('"slug":"web"');
  });
});

describe("the route checks the write path does not repeat hold an agent's change; a person keeps the 403", () => {
  test('trigger source: an agent session without project.gitops.read creates a change_request trigger: 202 held, the reason names the action; a person without it: 403', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.create']);
    const base = fx.headOf(w);
    const r = await call(bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-merged', type: 'change_request', prompt_template: 'synthetic merged' });
    const cr = expectHeld(r);
    expect(fx.headOf(w)).toBe(base);
    const [row] = await fx.requestsOf(w);
    const record = (row!.metadata as { held_change: { reason: string; detail: string | null } }).held_change;
    expect(record.reason).not.toBe('automerge');
    expect(record.detail).toMatch(/gitops\.read/);
    expect(row!.crId).toBe(cr.cr_id);

    // An account member reaches the account's one workspace at the member tier, which holds project.gitops.read. A
    // split-pending account has no sole workspace: the member holds only its role there, here without project.gitops.read
    // and every action that includes it (push, merge, review submit and act).
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    const person = await fx.personWithout(w, ['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.review.submit', 'project.review.act']);
    const refused = await call(person.bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-other', type: 'change_request', prompt_template: 'synthetic merged' });
    expect(refused.status).toBe(403);
    expect(String(refused.body.action)).toMatch(/gitops\.read$/);
    expect(fx.headOf(w)).toBe(base);
    expect(await fx.requestsOf(w)).toHaveLength(1);
  });

  test('handler agent: a worker session creates a trigger that starts wide: 202 held, reason agent_not_accessible; a person scoped out of wide: 403 agent_not_accessible', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.create', 'project.gitops.read']);
    const base = fx.headOf(w);
    const r = await call(bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-wide', type: 'change_request', prompt_template: 'synthetic', agent: 'wide' });
    const cr = expectHeld(r);
    expect(fx.headOf(w)).toBe(base);
    const [row] = await fx.requestsOf(w);
    expect(row!.crId).toBe(cr.cr_id);
    expect((row!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('agent_not_accessible');

    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'wide', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    const person = await fx.personWithout(w, []);
    const refused = await call(person.bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-other', type: 'change_request', prompt_template: 'synthetic', agent: 'wide' });
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible' } });
    expect(fx.headOf(w)).toBe(base);
  });

  test("scope policy_sets: an agent session sets an agent's policy set without project.connector.write: 202 held; a person without it: 403", async () => {
    const SETS =
      ROSTER.replace(
        '  narrow:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: []\n',
        '  narrow:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: [side-conn]\n',
      ) + '  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n    policy_sets:\n      synthetic:\n        description: Synthetic policy\n';
    const { w, writers } = await fx.served({}, {}, SETS);
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.agent.write']);
    const base = fx.headOf(w);
    const r = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/agents/narrow/scope`, { policy_sets: { 'side-conn': 'synthetic' } });
    const cr = expectHeld(r);
    expect(fx.headOf(w)).toBe(base);
    expect((await fx.heldFiles(cr.cr_id)).find((f) => f.path === 'kortix.yaml')!.content).toMatch(/policy_sets:\n\s+side-conn: synthetic/);

    const person = await fx.personWithout(w, ['project.connector.write']);
    const refused = await call(person.bearer, 'PUT', `/v1/projects/${w.projectId}/agents/narrow/scope`, { policy_sets: { 'side-conn': 'synthetic' } });
    expect(refused.status).toBe(403);
    expect(String(refused.body.action)).toMatch(/connector\.write$/);
    expect(fx.headOf(w)).toBe(base);
  });

  test("scope policy_sets equal to the agent's own: an agent session without project.connector.write gets the check's 403, nothing saved, no change request (nothing to hold)", async () => {
    const SET =
      ROSTER.replace(
        '  narrow:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: []\n',
        '  narrow:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: [side-conn]\n    policy_sets:\n      side-conn: synthetic\n',
      ) + '  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n    policy_sets:\n      synthetic:\n        description: Synthetic policy\n';
    const { w, writers } = await fx.served({}, {}, SET);
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.agent.write']);
    const base = fx.headOf(w);
    const r = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/agents/narrow/scope`, { policy_sets: { 'side-conn': 'synthetic' } });
    expect(r.status).toBe(403);
    expect(String(r.body.action)).toMatch(/connector\.write$/);
    expect(fx.headOf(w)).toBe(base);
    expect(await fx.requestsOf(w)).toEqual([]);
  });
});
