import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as realAccess from '../../projects/lib/access';
import * as realAuthorize from '../../iam/authorize';
import * as realDirectoryVisibility from '../../iam/directory-visibility';

const ACCOUNT_ID = '00000000-0000-4000-a000-000000000001';
const PROJECT_ID = '00000000-0000-4000-a000-000000000002';
const SECONDARY_ACCOUNT_ID = '00000000-0000-4000-a000-000000000003';
const USER_ID = '00000000-0000-4000-a000-000000000004';
const SESSION_ID = 'session-cost-summary-test';
const OTHER_MEMBER_ID = '00000000-0000-4000-a000-000000000005';

let authType = 'supabase';
let sandboxId: string | null = null;
let tokenProjectId: string | null = null;
let summaryInput: Record<string, unknown> | null = null;
let projectAccessInput: { projectId: string; action: string } | null = null;
let projectCapabilityInput: {
  userId: string;
  accountId: string;
  projectId: string;
  action: string;
} | null = null;
let projectCapabilityDenied = false;
let summaryGate: Promise<void> | null = null;
/**
 * `visibleDirectory` and `project.read`: an admin sees every member and project;
 * a plain member only themselves and PROJECT_ID; `members-only` holds
 * `member.read` but reads only PROJECT_ID.
 */
let directoryView: 'full' | 'own-only' | 'members-only' = 'full';
/** The stored owner of SESSION_ID; undefined = no such session in the account. */
let sessionOwner: string | null | undefined = USER_ID;

interface TestContext {
  set(key: string, value: unknown): void;
  req: {
    query(key: string): string | undefined;
    header(key: string): string | undefined;
  };
}

const summary = {
  totals: {
    llm_cost: 12.4,
    compute_cost: 34.02,
    total_cost: 46.42,
    request_count: 100,
    compute_seconds: 3600,
    session_count: 41,
    project_count: 3,
  },
  previous: { total_cost: 37.74 },
  series: [],
  models: [],
  model_series: [],
  members: [],
  member_series: [],
};

mock.module('../../middleware/auth', () => ({
  combinedAuth: async (c: TestContext, next: () => Promise<void>) => {
    c.set('userId', c.req.header('x-test-user') ?? USER_ID);
    c.set('authType', authType);
    if (sandboxId) c.set('sandboxId', sandboxId);
    if (tokenProjectId) {
      c.set('tokenProjectId', tokenProjectId);
      c.set('accountId', ACCOUNT_ID);
    }
    await next();
  },
}));

mock.module('../../middleware/resolve-account', () => ({
  resolveScopedAccountId: async (c: TestContext) => c.req.query('account_id') || ACCOUNT_ID,
}));

// #9272: account-wide usage reads require `billing.read`. Record the check.
const authorizedActions: string[] = [];
mock.module('../../iam/authorize', () => ({
  ...realAuthorize,
  assertAuthorized: async (_actor: unknown, action: string) => {
    authorizedActions.push(action);
  },
  // `project.read`: an admin reads every project; a plain member only PROJECT_ID.
  listAccessible: async () =>
    directoryView === 'full' ? { mode: 'all' } : { mode: 'allow_only', allowed: new Set([PROJECT_ID]) },
}));

// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub that
// lists exports by hand deletes every export it omits — the failure surfaces in
// whatever unrelated file imports the missing name next, attributed to no test.
mock.module('../../projects/lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async (_c: TestContext, projectId: string, action: string) => {
    projectAccessInput = { projectId, action };
    return { userId: USER_ID, row: { accountId: SECONDARY_ACCOUNT_ID } };
  },
  assertProjectCapability: async (
    _c: TestContext,
    userId: string,
    accountId: string,
    projectId: string,
    action: string,
  ) => {
    projectCapabilityInput = { userId, accountId, projectId, action };
    if (projectCapabilityDenied) {
      throw new HTTPException(403, { message: 'Forbidden' });
    }
  },
}));

// listCostByProject is mocked alongside getCostSummary purely because both
// live in the same module usage.ts imports from — this file never exercises
// the /cost-by-project route.
mock.module('../../shared/cost-rollups', () => ({
  getCostSummary: async (input: Record<string, unknown>) => {
    summaryInput = input;
    await summaryGate;
    return summary;
  },
  listCostByProject: async () => ({
    projects: [],
    total: 0,
    limit: 25,
    offset: 0,
    next_offset: null,
  }),
}));

// visibleDirectory's real `authorize` reads the action catalog in the database.
mock.module('../../iam/directory-visibility', () => ({
  ...realDirectoryVisibility,
  visibleDirectory: async () =>
    directoryView === 'own-only'
      ? { userIds: new Set([USER_ID]), groupIds: new Set(), projectIds: new Set([PROJECT_ID]) }
      : { userIds: null, groupIds: null, projectIds: null },
}));

// session-costs.ts is a real module usage.ts also imports (for the sibling
// session-costs routes). It is never exercised in this file, but it pulls in
// projects/lib/access's resolveSessionOwnerIdentities, which the mock above
// does not provide — mock it out too so that unrelated route's module load
// never runs.
mock.module('../../shared/session-costs', () => ({
  listSessionCosts: async () => {
    throw new Error('listSessionCosts should not be called from cost-summary tests');
  },
  getSessionCostRecord: async () => {
    throw new Error('getSessionCostRecord should not be called from cost-summary tests');
  },
  findSessionCostOwner: async (input: { sessionId: string }) =>
    input.sessionId === SESSION_ID && sessionOwner !== undefined ? { ownerId: sessionOwner } : null,
}));

const { usageApp } = await import('./usage');
const { COST_READ_MAX_WAITING } = await import('../../shared/cost-read-guard');

function createTestApp() {
  const app = new Hono();
  app.route('/v1/usage', usageApp);
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  });
  return app;
}

beforeEach(() => {
  authType = 'supabase';
  sandboxId = null;
  tokenProjectId = null;
  summaryInput = null;
  projectAccessInput = null;
  projectCapabilityInput = null;
  projectCapabilityDenied = false;
  summaryGate = null;
  directoryView = 'full';
  sessionOwner = USER_ID;
});

describe('GET /v1/usage/cost-summary read guard', () => {
  test('answers 429 once one read runs and the queue is full, then recovers', async () => {
    let release!: () => void;
    summaryGate = new Promise<void>((resolve) => (release = resolve));
    const app = createTestApp();
    // Fill the replica-wide queue with distinct callers: one caller is now
    // limited to two in-flight rollups before it can reach this guard.
    const running = Array.from({ length: 1 + COST_READ_MAX_WAITING }, (_, index) =>
      app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}`, {
        headers: { 'x-test-user': `cost-summary-caller-${index}` },
      }),
    );
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const refused = await app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}`, {
      headers: { 'x-test-user': 'cost-summary-overflow' },
    });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'Too many cost reads are queued on this server. Retry shortly.' });

    release();
    for (const response of await Promise.all(running)) expect(response.status).toBe(200);
    expect((await app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}`)).status).toBe(200);
  });
});

describe('GET /v1/usage/cost-summary', () => {
  test('scopes to the account by default and returns the summary envelope', async () => {
    const response = await createTestApp().request(
      `/v1/usage/cost-summary?account_id=${ACCOUNT_ID}`,
    );

    expect(response.status).toBe(200);
    // An account-wide read needs billing.read (#9272).
    expect(authorizedActions).toContain('billing.read');
    expect(summaryInput?.accountId).toBe(ACCOUNT_ID);
    expect(summaryInput?.projectId).toBeUndefined();
    expect(summaryInput?.sessionId).toBeUndefined();
    expect(await response.json()).toEqual(summary);
  });

  test('defaults the window to the trailing 30 days when from/to are absent', async () => {
    const response = await createTestApp().request('/v1/usage/cost-summary');

    expect(response.status).toBe(200);
    const window = (summaryInput as { window: { from: Date; to: Date } }).window;
    expect(window.to.getTime() - window.from.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });

  test('passes the parsed window through to the service', async () => {
    const response = await createTestApp().request(
      '/v1/usage/cost-summary?from=2026-07-01T00:00:00.000Z&to=2026-07-08T00:00:00.000Z',
    );

    expect(response.status).toBe(200);
    const window = (summaryInput as { window: { from: Date; to: Date } }).window;
    expect(window.from.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(window.to.toISOString()).toBe('2026-07-08T00:00:00.000Z');
  });

  test('forwards session_id scope alongside the resolved account', async () => {
    const response = await createTestApp().request(
      `/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&session_id=${SESSION_ID}`,
    );

    expect(response.status).toBe(200);
    expect(summaryInput?.accountId).toBe(ACCOUNT_ID);
    expect(summaryInput?.sessionId).toBe(SESSION_ID);
    expect(summaryInput?.projectId).toBeUndefined();
  });

  test('a caller who reads only their own session costs gets their own session, and 404 for anyone else\'s or an unknown one', async () => {
    directoryView = 'own-only';
    const url = `/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&session_id=${SESSION_ID}`;

    expect((await createTestApp().request(url)).status).toBe(200);
    expect(summaryInput?.sessionId).toBe(SESSION_ID);

    summaryInput = null;
    sessionOwner = '00000000-0000-4000-a000-000000000099';
    expect((await createTestApp().request(url)).status).toBe(404);
    expect(summaryInput).toBeNull();

    sessionOwner = undefined;
    expect((await createTestApp().request(url)).status).toBe(404);
    expect(summaryInput).toBeNull();
  });

  test('a caller who sees every owner reads any session of the account', async () => {
    sessionOwner = '00000000-0000-4000-a000-000000000099';
    const response = await createTestApp().request(
      `/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&session_id=${SESSION_ID}`,
    );
    expect(response.status).toBe(200);
    expect(summaryInput?.sessionId).toBe(SESSION_ID);
  });

  test('a caller who reads only their own spend gets member rows narrowed to themselves and their readable projects, and 403 for another member_id', async () => {
    directoryView = 'own-only';
    const app = createTestApp();

    expect((await app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}`)).status).toBe(200);
    expect(summaryInput?.memberUserIds).toEqual(new Set([USER_ID]));
    expect(summaryInput?.memberProjectIds).toEqual(new Set([PROJECT_ID]));

    summaryInput = null;
    const refused = await app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&member_id=${OTHER_MEMBER_ID}`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'You can read only your own spend' });
    expect(summaryInput).toBeNull();

    expect((await app.request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&member_id=${USER_ID}`)).status).toBe(200);
    // Read through a cast: the reset above narrows the let to `null`.
    const own = summaryInput as Record<string, unknown> | null;
    expect(own?.memberId).toBe(USER_ID);
    expect(own?.memberProjectIds).toEqual(new Set([PROJECT_ID]));
  });

  test('a caller who sees every member gets the whole member dimension and any member_id', async () => {
    const response = await createTestApp().request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&member_id=${OTHER_MEMBER_ID}`);

    expect(response.status).toBe(200);
    expect(summaryInput?.memberId).toBe(OTHER_MEMBER_ID);
    expect(summaryInput?.memberUserIds).toBeUndefined();
    expect(summaryInput?.memberProjectIds).toBeUndefined();
  });

  test('a caller with member.read but a restricted project.read sees every member, narrowed to the projects they read', async () => {
    directoryView = 'members-only';
    const response = await createTestApp().request(`/v1/usage/cost-summary?account_id=${ACCOUNT_ID}&member_id=${OTHER_MEMBER_ID}`);

    expect(response.status).toBe(200);
    expect(summaryInput?.memberId).toBe(OTHER_MEMBER_ID);
    expect(summaryInput?.memberUserIds).toBeUndefined();
    expect(summaryInput?.memberProjectIds).toEqual(new Set([PROJECT_ID]));
  });

  test('a project token: only its own member row unless its directory shows every member (an owner whose sole workspace it is)', async () => {
    tokenProjectId = PROJECT_ID;
    directoryView = 'own-only';
    const app = createTestApp();

    expect((await app.request(`/v1/usage/cost-summary?project_id=${PROJECT_ID}`)).status).toBe(200);
    expect(summaryInput?.projectId).toBe(PROJECT_ID);
    expect(summaryInput?.memberUserIds).toEqual(new Set([USER_ID]));
    // The named project was checked already: member spend is not narrowed again.
    expect(summaryInput?.memberProjectIds).toBeUndefined();
    expect((await app.request(`/v1/usage/cost-summary?project_id=${PROJECT_ID}&member_id=${OTHER_MEMBER_ID}`)).status).toBe(403);

    directoryView = 'full';
    summaryInput = null;
    expect((await app.request(`/v1/usage/cost-summary?project_id=${PROJECT_ID}`)).status).toBe(200);
    const all = summaryInput as Record<string, unknown> | null;
    expect(all?.memberUserIds).toBeUndefined();
  });

  test('rejects an inverted window with 400', async () => {
    const response = await createTestApp().request(
      '/v1/usage/cost-summary?from=2026-08-01T00:00:00.000Z&to=2026-07-01T00:00:00.000Z',
    );

    expect(response.status).toBe(400);
    expect(summaryInput).toBeNull();
  });

  test('infers the account from an accessible project when account_id is omitted', async () => {
    const response = await createTestApp().request(
      `/v1/usage/cost-summary?project_id=${PROJECT_ID}`,
    );

    expect(response.status).toBe(200);
    expect(projectAccessInput).toEqual({ projectId: PROJECT_ID, action: 'read' });
    expect(projectCapabilityInput).toEqual({
      userId: USER_ID,
      accountId: SECONDARY_ACCOUNT_ID,
      projectId: PROJECT_ID,
      action: 'project.gateway.spend.read',
    });
    expect(summaryInput?.accountId).toBe(SECONDARY_ACCOUNT_ID);
    expect(summaryInput?.projectId).toBe(PROJECT_ID);
  });

  test('denies project-scoped summaries without the spend capability', async () => {
    projectCapabilityDenied = true;

    const response = await createTestApp().request(
      `/v1/usage/cost-summary?project_id=${PROJECT_ID}`,
    );

    expect(response.status).toBe(403);
    expect(projectCapabilityInput).toEqual({
      userId: USER_ID,
      accountId: SECONDARY_ACCOUNT_ID,
      projectId: PROJECT_ID,
      action: 'project.gateway.spend.read',
    });
    expect(summaryInput).toBeNull();
  });

  test('preserves the account-wide sandbox-token rejection', async () => {
    authType = 'apiKey';
    sandboxId = '00000000-0000-4000-a000-000000000099';

    const response = await createTestApp().request('/v1/usage/cost-summary');

    expect(response.status).toBe(403);
    expect(summaryInput).toBeNull();
  });

  test('project token reads its own workspace slice by default, never the account or another workspace', async () => {
    tokenProjectId = PROJECT_ID;
    const app = createTestApp();
    // Own workspace: named, omitted, or with the account_id the CLI attaches
    // (the token's own workspace id or its own account) — always W's slice.
    for (const query of [
      `?project_id=${PROJECT_ID}`,
      '',
      `?account_id=${PROJECT_ID}`,
      `?project_id=${PROJECT_ID}&account_id=${ACCOUNT_ID}`,
    ]) {
      summaryInput = null;
      projectCapabilityInput = null;
      const own = await app.request(`/v1/usage/cost-summary${query}`);
      expect(own.status).toBe(200);
      // Read through a cast: the loop's reset narrows the lets to `null`.
      expect(projectCapabilityInput as unknown).toEqual({ userId: USER_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, action: 'project.usage.read' });
      expect((summaryInput as Record<string, unknown> | null)?.accountId).toBe(ACCOUNT_ID);
      expect((summaryInput as Record<string, unknown> | null)?.projectId).toBe(PROJECT_ID);
    }
    // Another workspace, another account, or an arbitrary session: refused.
    for (const query of [
      `?project_id=${SECONDARY_ACCOUNT_ID}`,
      `?account_id=${SECONDARY_ACCOUNT_ID}`,
      `?project_id=${PROJECT_ID}&session_id=${SESSION_ID}`,
    ]) {
      summaryInput = null;
      expect((await app.request(`/v1/usage/cost-summary${query}`)).status).toBe(403);
      expect(summaryInput).toBeNull();
    }
    projectCapabilityDenied = true;
    expect((await app.request(`/v1/usage/cost-summary?project_id=${PROJECT_ID}`)).status).toBe(403);
  });
});
