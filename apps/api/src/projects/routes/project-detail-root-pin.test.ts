/**
 * `PATCH /v1/projects/:projectId` with `default_branch`: the switch is pinned
 * to the tip of the new branch. The route reads the tip before it compares the
 * grants of the manifest that branch serves, and again after the row update.
 * A tip that moved in between was never compared: the route puts the old
 * default branch back and answers 409 `served_root_moved`.
 *
 * Drives the real `project-detail.ts` handler. The database, access, the grant
 * comparison and the tip reads are mocked; `mock.module` is process-global, so
 * this file runs in its own process.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const PROJECT_ID = '00000000-0000-4000-a000-0000000099c0';
const ACCOUNT_ID = '00000000-0000-4000-a000-0000000099c1';
const USER_ID = '00000000-0000-4000-a000-0000000099c2';

function projectRow(over: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    name: 'root-pin-test',
    repoUrl: 'https://example.invalid/root-pin-test.git',
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    status: 'active',
    metadata: {},
    lastOpenedAt: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

/** Every `.set({...})` the handler issued, in call order. */
let setCalls: Record<string, unknown>[] = [];
/** The tips `servedRootTip` answers, in call order. */
let tips: (string | null)[] = [];
let tipReads: string[] = [];

mock.module('../../shared/db', () => ({
  afterDbCommit: () => false,
  withDbTransaction: <T,>(action: () => Promise<T>): Promise<T> => action(),
  hasDatabase: true,
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        setCalls.push(values);
        const root = Object.fromEntries(Object.entries(values).filter(([key]) => key === 'defaultBranch' || key === 'manifestPath'));
        return { where: () => ({ returning: async () => [projectRow(root)] }) };
      },
    }),
  },
}));

const realAccess = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async () => ({ userId: USER_ID, row: projectRow(), projectRole: 'manager', effectiveRole: 'manager' }),
  assertProjectCapability: async () => {},
  projectCapabilityAllowed: async () => true,
}));

// The grant comparison passes: what this file covers is the pin around it.
const realGrants = await import('../agents/grants');
mock.module('../agents/grants', () => ({ ...realGrants, servedManifestGrants: async () => new Map() }));
const realCeiling = await import('../../middleware/agent-grant-ceiling');
mock.module('../../middleware/agent-grant-ceiling', () => ({ ...realCeiling, assertNoGrantEscalation: async () => {} }));
mock.module('../config-source/served-root-tip', () => ({
  servedRootTip: async (_row: unknown, branch: string) => {
    tipReads.push(branch);
    return tips.shift() ?? null;
  },
}));
const realDrives = await import('../../drives/service');
mock.module('../../drives/service', () => ({ ...realDrives, queueProjectFolderRecheck: async () => {} }));

const { projectsApp } = await import('../lib/app');
(await import('./project-detail')).registerProjectDetailRoutes();

function patch(body: Record<string, unknown>) {
  return projectsApp.request(`/${PROJECT_ID}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  setCalls = [];
  tips = [];
  tipReads = [];
});

describe('PATCH default_branch is pinned to the tip it compared', () => {
  test('the tip did not move: 200, one update to the new branch', async () => {
    tips = ['a'.repeat(40), 'a'.repeat(40)];
    const res = await patch({ default_branch: 'side' });
    expect(res.status, await res.text()).toBe(200);
    expect(tipReads).toEqual(['side', 'side']);
    expect(setCalls.map((s) => s.defaultBranch)).toEqual(['side']);
  });

  test('a commit landed on the new branch after the comparison: 409 served_root_moved, the old default branch is put back', async () => {
    tips = ['a'.repeat(40), 'b'.repeat(40)];
    const res = await patch({ default_branch: 'side' });
    const body = (await res.json()) as { code?: string };
    expect(res.status).toBe(409);
    expect(body.code).toBe('served_root_moved');
    expect(setCalls.map((s) => [s.defaultBranch, s.manifestPath])).toEqual([
      ['side', undefined],
      ['main', 'kortix.yaml'],
    ]);
  });

  test('the branch was created after the comparison (no tip, then a tip): 409, put back', async () => {
    tips = [null, 'c'.repeat(40)];
    const res = await patch({ default_branch: 'side' });
    expect(res.status).toBe(409);
    expect(setCalls.at(-1)?.defaultBranch).toBe('main');
  });

  test('no root change (an icon only) reads no tip', async () => {
    const res = await patch({ icon: '🚀' });
    expect(res.status).toBe(200);
    expect(tipReads).toEqual([]);
  });
});
