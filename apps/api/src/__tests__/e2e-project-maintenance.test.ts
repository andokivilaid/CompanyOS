import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { RepositoryDisconnectedError } from '../shared/repository-health';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as realSandboxProxyBackend from '../sandbox-proxy/backend';

let sandboxCandidates: any[] = [];
let branchCandidates: any[] = [];
let providerStops: string[] = [];
let cacheInvalidations: string[] = [];
let branchDeletes: string[] = [];
let updateCalls: Array<{ table: unknown; updates: Record<string, unknown> }> = [];
let providerStopError: Error | null = null;
let branchDeleteError: Error | null = null;
let branchDeleteResult: boolean | null = true;
let auditInserts: Array<Record<string, unknown>> = [];

mock.module('../config', () => ({
  config: { KORTIX_SANDBOX_AUTOSTOP_MINUTES: 15 },
  SANDBOX_VERSION: 'test',
  PLATFORM_FEE_MARKUP: 0,
  getToolCost: () => 0,
}));

mock.module('../shared/db', () => ({
  hasDatabase: true,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === sessionSandboxes) return sandboxCandidates;
            return [];
          },
        }),
        innerJoin: () => ({
          where: () => ({
            // The sweep now orders oldest-first (forward-progress guarantee) and
            // excludes never-deletable rows in SQL; this mock ignores predicates
            // and returns the fixtures, so orderBy is a passthrough here.
            orderBy: () => ({
              limit: async () => branchCandidates,
            }),
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (updates: Record<string, unknown>) => ({
        where: async () => {
          updateCalls.push({ table, updates });
        },
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        auditInserts.push(values);
        return { returning: async () => [{ eventId: 'audit_test', ...values }] };
      },
    }),
  },
}));

const actualProviders = await import('../platform/providers');
mock.module('../platform/providers', () => ({
  ...actualProviders,
  WarmRuntimeUnavailableError: class WarmRuntimeUnavailableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'WarmRuntimeUnavailableError';
    }
  },
  getProvider: () => ({
    stop: async (externalId: string) => {
      providerStops.push(externalId);
      if (providerStopError) throw providerStopError;
    },
  }),
}));

mock.module('../sandbox-proxy/backend', () => ({
  ...realSandboxProxyBackend,
  invalidateSandbox: (externalId: string) => {
    cacheInvalidations.push(externalId);
  },
}));

const realGit = await import('../projects/git');
mock.module('../projects/git', () => ({
  ...realGit,
  grepRepoFiles: async () => [],
  searchRepoFileNames: async () => [],
  archiveRepoSubtree: async () => undefined,
  deleteRemoteSessionBranch: async (_project: unknown, branchName: string) => {
    branchDeletes.push(branchName);
    if (branchDeleteError) throw branchDeleteError;
    return branchDeleteResult;
  },
  listRepoFiles: async () => [],
  loadProjectConfig: async () => ({}),
  readRepoFile: async () => '',
  isRepoFileNotFoundError: () => false,
  readManifestFromRepo: async () => null,
  listBranches: async () => [],
  remoteBranchExists: async () => true,
  listCommits: async () => ({ entries: [], nextCursor: null }),
  getCommit: async () => null,
  getCommitDiff: async () => null,
  getFileHistory: async () => ({ entries: [], nextCursor: null }),
  getFileAtRef: async () => null,
  resolveCommitSha: async () => 'a'.repeat(40),
  resolveFastBootGitHint: async () => ({ baseSha: 'a'.repeat(40) }),
  resolveTreeOid: async () => 'b'.repeat(40),
  materializeRepoContext: async () => '/tmp/fake-snapshot-context',
  resolveBranchTip: async () => 'a'.repeat(40),
  getBranchDiff: async () => ({ files: [], diff: '' }),
  getDiffBetweenShas: async () => ({ files: [], diff: '' }),
  previewMerge: async () => ({ canMerge: true, conflicts: [] }),
  mergeBranches: async () => ({ mergedSha: 'a'.repeat(40) }),
  commitFileToBranch: async () => ({ commitSha: 'a'.repeat(40) }),
  getMergeBase: async () => 'a'.repeat(40),
  diffStat: async () => ({ files: [], additions: 0, deletions: 0 }),
  invalidateProjectMirror: () => {},
}));

mock.module('../projects/session-lifecycle/undelivered-prompts', () => ({
  reconcileUndeliveredPrompts: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0 }),
}));

// Spread the real module rather than hand-listing its surface: a mock REPLACES
// the module, so every export the code under test imports must exist here, and
// hand-maintained lists rot into `SyntaxError: Export named 'x' not found` the
// moment the module grows one. Neither of these modules connects to anything at
// import time, so pulling the real one in stays hermetic.
const actualReaper = await import('../projects/sandbox-reaper');
mock.module('../projects/sandbox-reaper', () => ({
  ...actualReaper,
  reapAndReconcileSandboxes: async () => ({
    candidates: 0,
    stopped: 0,
    reconciled: 0,
    billingClosed: 0,
    skipped: 0,
    errors: 0,
  }),
  reconcileOrphanComputeSessions: async () => ({ checked: 0, closed: 0, errors: 0 }),
  reconcileStuckActiveSessions: async () => ({ candidates: 0, reconciled: 0, billingClosed: 0, errors: 0 }),
  reapOrphanProviderBoxes: async () => ({ listed: 0, orphans: 0, stopped: 0, errors: 0 }),
  countBillingInvariantViolations: async () => 0,
}));

const {
  hasOpenPullRequestMarker,
  postgresTimestampParam,
  sweepExpiredSessionBranches,
} = await import('../projects/maintenance');

beforeEach(() => {
  sandboxCandidates = [];
  branchCandidates = [];
  providerStops = [];
  cacheInvalidations = [];
  branchDeletes = [];
  updateCalls = [];
  providerStopError = null;
  branchDeleteError = null;
  branchDeleteResult = true;
  auditInserts = [];
  process.env.KORTIX_SANDBOX_IDLE_TTL = '3600000';
  process.env.KORTIX_BRANCH_RETENTION_DAYS = '90';
});

describe('project maintenance', () => {
  test('keeps credentialless hosted branches pending and retries after credentials return', async () => {
    branchCandidates = [{ sessionId: 'session-old', branchName: 'session-old', metadata: {}, projectId: '00000000-0000-4000-a000-000000000201', repoUrl: 'https://github.com/synthetic/repository.git', defaultBranch: 'main', manifestPath: 'kortix.yaml' }];
    const errorLog = spyOn(console, 'error').mockImplementation(() => {});
    try {
      branchDeleteResult = null;
      expect(await sweepExpiredSessionBranches()).toEqual({ candidates: 1, deleted: 0, skipped: 1, errors: 0 });
      expect(errorLog).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(1);
      const metadata = updateCalls[0]?.updates.metadata;
      expect(metadata).toBeInstanceOf(SQL);
      if (!(metadata instanceof SQL)) throw new Error('Expected a SQL metadata merge');
      const query = new PgDialect().sqlToQuery(metadata);
      expect(JSON.stringify(query.params)).toContain('failed_at');
      expect(JSON.stringify(query.params)).not.toContain('deleted_at');
      expect(auditInserts).toHaveLength(0);
      branchDeleteResult = true;
      expect(await sweepExpiredSessionBranches()).toEqual({ candidates: 1, deleted: 1, skipped: 0, errors: 0 });
    } finally {
      errorLog.mockRestore();
    }
  });

  test('defers disconnected repositories without marking branches deleted, then retries', async () => {
    branchCandidates = [{ sessionId: 'session-old', branchName: 'session-old', baseRef: 'main', metadata: {}, projectId: '00000000-0000-4000-a000-000000000201', repoUrl: 'https://github.com/synthetic/repository.git', defaultBranch: 'main', manifestPath: 'kortix.yaml' }];
    const errorLog = spyOn(console, 'error').mockImplementation(() => {});
    try {
      branchDeleteError = new RepositoryDisconnectedError({ reason: 'app_uninstalled', repository: 'synthetic/repository', installationId: null });
      expect(await sweepExpiredSessionBranches()).toEqual({ candidates: 1, deleted: 0, skipped: 1, errors: 0 });
      expect(errorLog).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(1);
      expect(auditInserts).toHaveLength(0);
      branchDeleteError = null;
      expect(await sweepExpiredSessionBranches()).toEqual({ candidates: 1, deleted: 1, skipped: 0, errors: 0 });
    } finally {
      errorLog.mockRestore();
    }
  });

  test('still reports unclassified branch deletion failures as errors', async () => {
    branchCandidates = [{ sessionId: 'session-old', branchName: 'session-old', metadata: {}, projectId: '00000000-0000-4000-a000-000000000201', repoUrl: '/synthetic', defaultBranch: 'main', manifestPath: 'kortix.yaml' }];
    const errorLog = spyOn(console, 'error').mockImplementation(() => {});
    try {
      branchDeleteError = new Error('remote unavailable');
      expect(await sweepExpiredSessionBranches()).toEqual({ candidates: 1, deleted: 0, skipped: 0, errors: 1 });
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
    }
  });

  test('detects open PR metadata before branch GC', () => {
    expect(hasOpenPullRequestMarker({ open_pr: true })).toBe(true);
    expect(hasOpenPullRequestMarker({ pull_request: { state: 'open' } })).toBe(true);
    expect(hasOpenPullRequestMarker({ github_pull_request: { state: 'closed' } })).toBe(false);
    expect(hasOpenPullRequestMarker({})).toBe(false);
  });

  test('formats raw SQL timestamp parameters as strings', () => {
    expect(postgresTimestampParam(new Date('2026-05-15T21:08:13.000Z')))
      .toBe('2026-05-15T21:08:13.000Z');
  });

  test('deletes expired session branches and records branch GC metadata', async () => {
    branchCandidates = [
      {
        sessionId: 'session-old',
        branchName: 'session-old',
        baseRef: 'main',
        metadata: { existing: true },
        projectId: '00000000-0000-4000-a000-000000000201',
        repoUrl: 'https://github.com/kortix-ai/project.git',
        defaultBranch: 'main',
        manifestPath: 'kortix.yaml',
      },
      {
        sessionId: 'session-pr',
        branchName: 'session-pr',
        baseRef: 'main',
        metadata: { pull_request: { state: 'open' } },
        projectId: '00000000-0000-4000-a000-000000000201',
        repoUrl: 'https://github.com/kortix-ai/project.git',
        defaultBranch: 'main',
        manifestPath: 'kortix.yaml',
      },
    ];

    const now = new Date('2026-05-15T00:00:00Z');
    const result = await sweepExpiredSessionBranches(now);

    expect(result).toEqual({ candidates: 2, deleted: 1, skipped: 1, errors: 0 });
    expect(branchDeletes).toEqual(['session-old']);
    expect(updateCalls.some((call) => call.table === projectSessions)).toBe(true);
  });

  // Branch GC deletes a git branch on the project's remote: a data deletion
  // no request drives, which used to leave no audit row.
  test('a deleted session branch writes one git.branch.deleted row', async () => {
    branchCandidates = [
      {
        sessionId: 'session-old',
        branchName: 'session-old',
        baseRef: 'main',
        metadata: {},
        accountId: '00000000-0000-4000-a000-000000000101',
        projectId: '00000000-0000-4000-a000-000000000201',
        repoUrl: 'https://github.com/kortix-ai/project.git',
        defaultBranch: 'main',
        manifestPath: 'kortix.yaml',
      },
    ];

    await sweepExpiredSessionBranches(new Date('2026-05-15T00:00:00Z'));

    const rows = auditInserts.filter((row) => row.action === 'git.branch.deleted');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: '00000000-0000-4000-a000-000000000101',
      projectId: '00000000-0000-4000-a000-000000000201',
      sessionId: 'session-old',
      resourceType: 'git_repository',
      resourceId: '00000000-0000-4000-a000-000000000201',
      outcome: 'success',
    });
    expect(rows[0]!.metadata).toMatchObject({ branch_name: 'session-old', reason: 'retention_expired' });
  });
});
