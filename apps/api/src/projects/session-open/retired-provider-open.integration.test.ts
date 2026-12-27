/**
 * Integration test (real local PostgreSQL): a session whose box lived on a
 * provider this deployment no longer runs opens on the default provider.
 *
 * Daytona was removed in 2026-12 (E2B before it). The `sandbox_provider` enum
 * keeps both values, so old sessions still carry them. Before this rule an
 * open of such a session reused the stored provider: a stopped box was never
 * resumed, a session with no box was never allocated one, and an active row
 * threw out of `getProvider`. The session could not open again.
 *
 * Now the open treats the old row as "no live box": the row becomes a retired
 * row, the next open claims it, and the fresh box starts on the default
 * provider. The session row records that provider. The fresh box restores
 * the conversation from the session log at boot, as every fresh box does.
 *
 * Only the allocation itself is replaced (it would call the provider). Every
 * read and write is the shipped code against real rows.
 */
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';

const allocated: Array<{ sessionId: string; providerName: string }> = [];
let allocatedMetadata: Record<string, unknown> | undefined;
// Spread the real module first: a bare factory drops every export the importers read.
const realAllocator = await import('../lib/session-runtime-allocator');
const realRepositoryAccess = await import('../lib/session-repository-access');
mock.module('../lib/session-runtime-allocator', () => ({
  ...realAllocator,
  allocateSessionRuntime: (input: {
    sessionId: string;
    providerName: string;
    runtimeMetadata?: Record<string, unknown>;
  }) => {
    allocatedMetadata = input.runtimeMetadata;
    allocated.push({ sessionId: input.sessionId, providerName: input.providerName });
  },
}));
mock.module('../lib/session-repository-access', () => ({
  ...realRepositoryAccess,
  // The seeded project has no repository to read a manifest from.
  refreshSessionRepositoryAccess: async () => false,
  refreshSessionRepositoryVerdict: async () => ({ access: false, byView: false, viewMode: false }),
}));

const { openSession } = await import('./session-open');
const { restartSession } = await import('../session-lifecycle/actions');
const { config } = await import('../../config');
const { db } = await import('../../shared/db');
const { localTestDatabaseUrl, removeSeeded, seedProject } = await import(
  '../../__tests__/helpers/integration-fixtures'
);
type SeededProject = Awaited<ReturnType<typeof seedProject>>;

type Row = Record<string, unknown>;
const rows = (result: unknown) => ((result as { rows?: Row[] }).rows ?? result) as Row[];

let project: SeededProject;
const savedConfig: Record<string, unknown> = {};

beforeAll(async () => {
  localTestDatabaseUrl();
  savedConfig.ALLOWED_SANDBOX_PROVIDERS = config.ALLOWED_SANDBOX_PROVIDERS;
  savedConfig.PLATINUM_API_KEY = config.PLATINUM_API_KEY;
  savedConfig.KORTIX_URL = config.KORTIX_URL;
  config.ALLOWED_SANDBOX_PROVIDERS = ['platinum'];
  config.PLATINUM_API_KEY = 'pt_test_retired_provider_open';
  // A public callback URL: a loopback one refuses every allocation.
  config.KORTIX_URL = 'https://api.example.test';
  project = await seedProject('retired-provider-open');
});

afterAll(async () => {
  // The identity guard deletes a row that names a box only for a deleted session.
  await db.execute(sql`
    update kortix.project_sessions
       set metadata = coalesce(metadata, '{}'::jsonb) || '{"deletedAt":"cleanup"}'::jsonb
     where project_id = ${project.project_id}::uuid`);
  await db.execute(sql`delete from kortix.session_sandboxes where project_id = ${project.project_id}::uuid`);
  await db.execute(sql`delete from kortix.project_sessions where project_id = ${project.project_id}::uuid`);
  await removeSeeded([project]);
  for (const [key, value] of Object.entries(savedConfig)) {
    (config as unknown as Record<string, unknown>)[key] = value;
  }
});

beforeEach(() => {
  allocated.length = 0;
});

/** A session stored on `provider`, with a sandbox row in `box` (or none). */
async function seedOldSession(input: {
  provider: string;
  sessionStatus: 'running' | 'stopped';
  box: { status: 'active' | 'stopped' | 'error'; externalId: string | null; metadata?: Row } | null;
}): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.project_sessions
      (session_id, account_id, project_id, branch_name, agent_name, status, sandbox_provider)
    values
      (${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${`session/${sessionId}`},
       'default', ${input.sessionStatus}::kortix.project_session_status,
       ${input.provider}::kortix.sandbox_provider)`);
  if (input.box) {
    await db.execute(sql`
      insert into kortix.session_sandboxes
        (sandbox_id, session_id, account_id, project_id, external_id, provider, status, metadata)
      values
        (${sessionId}::uuid, ${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid,
         ${input.box.externalId}, ${input.provider}::kortix.sandbox_provider,
         ${input.box.status}::kortix.session_sandbox_status, ${JSON.stringify(input.box.metadata ?? {})}::jsonb)`);
  }
  return sessionId;
}

function open(sessionId: string, sessionStatus: string, provider: string, extra: { keepStopped?: boolean } = {}) {
  return openSession({
    loaded: {
      row: {
        accountId: project.account_id,
        projectId: project.project_id,
        repoUrl: 'https://example.test/retired-provider-open.git',
        defaultBranch: 'main',
        manifestPath: 'kortix.yaml',
        metadata: {},
      } as never,
      userId: crypto.randomUUID(),
    },
    visible: {
      row: {
        status: sessionStatus,
        sandboxProvider: provider,
        baseRef: 'main',
        agentName: 'default',
        runtimeSessionId: 'ses_old',
        accountId: project.account_id,
        metadata: {},
      },
    },
    projectId: project.project_id,
    sessionId,
    ...extra,
  });
}

async function sessionProvider(sessionId: string): Promise<string> {
  const [row] = rows(
    await db.execute(sql`select sandbox_provider from kortix.project_sessions where session_id = ${sessionId}`),
  );
  return row!.sandbox_provider as string;
}

async function sandboxRows(sessionId: string): Promise<Row[]> {
  return rows(
    await db.execute(sql`select provider, status, external_id from kortix.session_sandboxes where session_id = ${sessionId}`),
  );
}

test('a stopped Daytona box: the open starts a fresh box on Platinum', async () => {
  const sessionId = await seedOldSession({
    provider: 'daytona',
    sessionStatus: 'stopped',
    box: { status: 'stopped', externalId: 'old-daytona-box-1' },
  });

  const result = await open(sessionId, 'stopped', 'daytona');

  expect(result.stage).toBe('provisioning');
  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
  // The old row was claimed: the allocation inserts the new one.
  expect(await sandboxRows(sessionId)).toEqual([]);
});

test('an active Daytona row: the open does not throw and starts a fresh box on Platinum', async () => {
  const sessionId = await seedOldSession({
    provider: 'daytona',
    sessionStatus: 'running',
    box: { status: 'active', externalId: 'old-daytona-box-2' },
  });

  const result = await open(sessionId, 'running', 'daytona');

  expect(result.stage).toBe('provisioning');
  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
  expect(await sandboxRows(sessionId)).toEqual([]);
});

test('a Daytona session with no sandbox row: the open allocates on Platinum', async () => {
  const sessionId = await seedOldSession({ provider: 'daytona', sessionStatus: 'running', box: null });

  const result = await open(sessionId, 'running', 'daytona');

  expect(result.stage).toBe('provisioning');
  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
});

test('a keep-alive poll of a deliberately stopped Daytona session does not wake it', async () => {
  const sessionId = await seedOldSession({
    provider: 'daytona',
    sessionStatus: 'stopped',
    box: { status: 'stopped', externalId: 'old-daytona-box-3', metadata: { stopReason: 'idle_grace' } },
  });

  const result = await open(sessionId, 'stopped', 'daytona', { keepStopped: true });

  expect(result.stage).toBe('stopped');
  expect(allocated).toEqual([]);
  // The old box is gone, so the row gives it up; it keeps its provider until a real open.
  expect(await sandboxRows(sessionId)).toEqual([{ provider: 'daytona', status: 'stopped', external_id: null }]);
  expect(await sessionProvider(sessionId)).toBe('daytona');

  // The explicit open that follows wakes it, on Platinum.
  const opened = await open(sessionId, 'stopped', 'daytona');
  expect(opened.stage).toBe('provisioning');
  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
});

test('a Platinum session keeps its row: nothing is retired', async () => {
  const sessionId = await seedOldSession({ provider: 'platinum', sessionStatus: 'running', box: null });

  await open(sessionId, 'running', 'platinum');

  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
});

function restart(sessionId: string, provider: string) {
  return restartSession({
    loaded: {
      row: {
        accountId: project.account_id,
        projectId: project.project_id,
        repoUrl: 'https://example.test/retired-provider-open.git',
        defaultBranch: 'main',
        manifestPath: 'kortix.yaml',
        metadata: {},
      },
      userId: crypto.randomUUID(),
    },
    session: {
      sandboxProvider: provider,
      baseRef: 'main',
      agentName: 'default',
      runtimeSessionId: 'ses_old',
      metadata: {},
    },
    projectId: project.project_id,
    sessionId,
  });
}

test('a restart of a stopped Daytona session starts a fresh box on Platinum', async () => {
  const sessionId = await seedOldSession({
    provider: 'daytona',
    sessionStatus: 'stopped',
    box: { status: 'stopped', externalId: 'old-daytona-box-4' },
  });

  const result = await restart(sessionId, 'daytona');

  expect(result.status).toBe(202);
  expect(allocated).toEqual([{ sessionId, providerName: 'platinum' }]);
  expect(await sessionProvider(sessionId)).toBe('platinum');
  // The old row gave up its box and was cleared for the fresh one.
  expect(await sandboxRows(sessionId)).toEqual([]);
});

// Platinum refuses a create key it already used for another box, and the
// provisioner skips only 5 of them: a session that had more boxes could never
// be retried after a failed start.
test('a restart of a session whose start failed counts on from its last create attempt', async () => {
  const sessionId = await seedOldSession({
    provider: 'platinum',
    sessionStatus: 'stopped',
    box: { status: 'error', externalId: null, metadata: { platinumCreateAttempt: 9 } },
  });

  expect((await restart(sessionId, 'platinum')).status).toBe(202);
  expect(allocatedMetadata?.platinumCreateAttempt).toBe(10);
});
