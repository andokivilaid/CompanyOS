/**
 * Integration test (real local DB): account erasure empties the stores outside
 * the database before the rows that name them go (KRTX-1734): the parked
 * provider boxes, each project's session files and each Kortix-managed repo.
 * A failure in any of them leaves the account in place, so the run retries.
 *
 * Real: every row, the FK cascade and the deletion routine. Fakes: the provider
 * VM API, the Storage bucket (listing one level, as Supabase Storage does),
 * the git host, Stripe and the auth admin API.
 */
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accounts, creditAccounts, sessionSandboxes } from '@kortix/db';

/** The `session-attachments` bucket: `<project_id>/<session_id>/<attachment_id>`. */
const bucket = new Set<string>();
const removedBoxes: string[] = [];
const intentAtRemove = new Map<string, boolean>();
const cancelledSubscriptions: string[] = [];
const deletedRepos: string[] = [];
let failBoxRemove = false;
/** What the provider throws when `failBoxRemove` is set. */
let boxRemoveError: Error = new Error('provider unavailable');
let failRepoDelete = false;

const realSupabase = await import('../../shared/supabase');
mock.module('../../shared/supabase', () => ({
  ...realSupabase,
  getSupabase: () => ({
    auth: { admin: { deleteUser: async () => ({ error: null }) } },
    storage: {
      from: () => ({
        list: async (prefix: string) => ({
          data: [
            ...new Set(
              [...bucket]
                .filter((key) => key.startsWith(`${prefix}/`))
                .map((key) => key.slice(prefix.length + 1).split('/')[0]!),
            ),
          ].map((name) => ({ name })),
          error: null,
        }),
        remove: async (keys: string[]) => {
          for (const key of keys) bucket.delete(key);
          return { error: null };
        },
      }),
    },
  }),
}));
const realStripe = await import('../../shared/stripe');
mock.module('../../shared/stripe', () => ({
  ...realStripe,
  getStripe: () => ({
    subscriptions: {
      cancel: async (id: string) => {
        cancelledSubscriptions.push(id);
        return {};
      },
    },
  }),
}));
const realProviders = await import('../../platform/providers');
mock.module('../../platform/providers', () => ({
  ...realProviders,
  tryGetProvider: () => ({
    stop: async () => undefined,
    remove: async (externalId: string) => {
      if (failBoxRemove) throw boxRemoveError;
      // KRTX-2671: the provider's `removed` webhook reads the row as the box
      // goes. Recorded at remove time — the rows are gone after the flow.
      const [row] = await db
        .select({ metadata: sessionSandboxes.metadata })
        .from(sessionSandboxes)
        .where(eq(sessionSandboxes.externalId, externalId))
        .limit(1);
      intentAtRemove.set(
        externalId,
        ((row?.metadata as Record<string, unknown> | null) ?? {}).kortixRemovalIntentAt != null,
      );
      removedBoxes.push(externalId);
    },
  }),
}));
// KRTX-4566 characterization: the workspace-volume delete is recorded, never a
// real provider call, so the volume phase can be pinned in isolation.
const deletedVolumes: string[] = [];
const realWorkspaceVolume = await import('../../platform/services/workspace-volume');
mock.module('../../platform/services/workspace-volume', () => ({
  ...realWorkspaceVolume,
  deleteSessionWorkspaceVolume: async (sessionId: string) => {
    deletedVolumes.push(sessionId);
  },
}));

const realGitBackends = await import('../../projects/git-backends');
mock.module('../../projects/git-backends', () => ({
  ...realGitBackends,
  getBackend: () => ({
    deleteRepo: async (ref: { repoName: string | null }) => {
      if (failRepoDelete) throw new Error('git host unavailable');
      deletedRepos.push(String(ref.repoName));
    },
  }),
}));

const sentry = await import('../../lib/sentry');
const { __resetProviderAuthOutageForTest } = await import('../../shared/provider-auth');
const { BillingError } = await import('../../errors');
const { db } = await import('../../shared/db');
const { deleteAccountImmediately } = await import('./account-deletion');
const { deleteAccountExternalStores } = await import('./account-erasure-stores');

const seeded: string[] = [];

/** A personal account with a managed project, a user-connected project, and boxes in every parked state. */
async function seed() {
  const accountId = crypto.randomUUID();
  const managed = crypto.randomUUID();
  const connected = crypto.randomUUID();
  const box = (status: string) => ({ sandboxId: crypto.randomUUID(), externalId: `ext-${status}-${accountId}`, status });
  // The running box is the reclaim pass's; the parked ones are this step's.
  const boxes = [box('active'), box('stopped'), box('archived')];
  await db.insert(accounts).values({ accountId, name: 'erasure-stores' });
  await db.insert(creditAccounts).values({ accountId, stripeSubscriptionId: `sub_${accountId}` });
  await db.execute(sql`
    INSERT INTO kortix.projects (project_id, account_id, name, repo_url, metadata, split_pending) VALUES
      (${managed}::uuid, ${accountId}::uuid, 'managed', 'https://git.example.test/managed.git',
       ${JSON.stringify({ git: { managed: true, provider: 'local', name: `repo-${managed}` } })}::jsonb, true),
      (${connected}::uuid, ${accountId}::uuid, 'connected', 'https://github.com/someone/theirs.git', '{}'::jsonb, true)`);
  for (const [i, b] of boxes.entries()) {
    const sessionId = `erasure-${b.sandboxId}`;
    await db.execute(sql`
      INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, status)
      VALUES (${sessionId}, ${accountId}::uuid, ${managed}::uuid, ${`br-${i}-${b.sandboxId}`},
              ${b.status === 'active' ? 'running' : 'stopped'})`);
    await db.execute(sql`
      INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status, external_id)
      VALUES (${b.sandboxId}::uuid, ${sessionId}, ${accountId}::uuid, ${managed}::uuid,
              ${b.status}::kortix.session_sandbox_status, ${b.externalId})`);
  }
  bucket.add(`${managed}/s1/a1`).add(`${managed}/s1/a2`).add(`${connected}/s2/a3`);
  seeded.push(accountId);
  return { accountId, managed, connected, boxes };
}

const accountExists = async (accountId: string) =>
  (await db.select({ id: accounts.accountId }).from(accounts).where(eq(accounts.accountId, accountId))).length > 0;

beforeEach(() => {
  removedBoxes.length = 0;
  intentAtRemove.clear();
  cancelledSubscriptions.length = 0;
  deletedRepos.length = 0;
  deletedVolumes.length = 0;
  failBoxRemove = false;
  boxRemoveError = new Error('provider unavailable');
  failRepoDelete = false;
  __resetProviderAuthOutageForTest();
});

afterAll(async () => {
  for (const accountId of seeded) {
    await db.execute(sql`DELETE FROM kortix.accounts WHERE account_id = ${accountId}::uuid`).catch(() => undefined);
  }
});

describe('account erasure empties the stores outside the database', () => {
  test('parked boxes, every session file and the managed repo go; the connected repo and other files stay', async () => {
    const { accountId, managed, boxes } = await seed();
    const neighbor = `${crypto.randomUUID()}/s9/a9`;
    bucket.add(neighbor);

    await deleteAccountImmediately(accountId, accountId);

    // Each box once: the reclaim removes the running one, this step the parked ones.
    expect(removedBoxes.sort()).toEqual(boxes.map((b) => b.externalId).sort());
    expect([...bucket]).toEqual([neighbor]);
    expect(deletedRepos).toEqual([`repo-${managed}`]);
    expect(await accountExists(accountId)).toBe(false);
    bucket.delete(neighbor);
  });

  test('a parked box this step removes is stamped with the removal intent at remove time', async () => {
    const { accountId, boxes } = await seed();

    await deleteAccountImmediately(accountId, accountId);

    // The provider's `removed` webhook reads the row as the box goes (KRTX-2671:
    // the reported occurrence landed 931 ms after the reclaim summary, whose
    // select never sees a parked row). A parked box removed without the stamp
    // classifies its teardown as a lost runtime. The stamp must be committed
    // before the remove call resolves.
    const stopped = boxes.find((b) => b.status === 'stopped')!;
    const archived = boxes.find((b) => b.status === 'archived')!;
    expect(intentAtRemove.get(stopped.externalId)).toBe(true);
    expect(intentAtRemove.get(archived.externalId)).toBe(true);
    // The running box: the reclaim pass already stamps it.
    const active = boxes.find((b) => b.status === 'active')!;
    expect(intentAtRemove.get(active.externalId)).toBe(true);
  });

  test('a box the provider will not remove keeps the account, its files and its repo; the retry finishes', async () => {
    const { accountId, managed } = await seed();
    failBoxRemove = true;

    await expect(deleteAccountImmediately(accountId, accountId)).rejects.toThrow('could not be removed');
    expect(await accountExists(accountId)).toBe(true);
    expect(bucket.size).toBe(3);
    expect(deletedRepos).toEqual([]);
    // The stores go before the money steps: the subscription is still there.
    expect(cancelledSubscriptions).toEqual([]);

    failBoxRemove = false;
    await deleteAccountImmediately(accountId, accountId);
    expect(await accountExists(accountId)).toBe(false);
    expect(bucket.size).toBe(0);
    expect(deletedRepos).toEqual([`repo-${managed}`]);
    expect(cancelledSubscriptions).toEqual([`sub_${accountId}`]);
  });

  // KRTX-4883: the provider credential (Daytona, since removed) was dead (HTTP
  // 401 "Invalid credentials"), so every parked box failed and the request
  // answered a bare 500 whose error group named the account, not the outage.
  test('a dead provider credential answers a retryable 503 and pages the outage once, not the account', async () => {
    const { accountId } = await seed();
    failBoxRemove = true;
    boxRemoveError = Object.assign(new Error('Invalid credentials'), { statusCode: 401 });
    const captured = spyOn(sentry, 'captureException').mockImplementation(() => undefined);

    try {
      const err = await deleteAccountImmediately(accountId, accountId).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(BillingError);
      expect((err as InstanceType<typeof BillingError>).statusCode).toBe(503);
      expect((err as Error).message).not.toContain(accountId);
      // Two parked boxes failed, one page: the provider outage, with its remediation.
      expect(captured).toHaveBeenCalledTimes(1);
      expect(String(captured.mock.calls[0]?.[0])).toContain('API rejects every call');
      // Still retryable: nothing was erased.
      expect(await accountExists(accountId)).toBe(true);
      expect(cancelledSubscriptions).toEqual([]);
    } finally {
      captured.mockRestore();
    }

    failBoxRemove = false;
    await deleteAccountImmediately(accountId, accountId);
    expect(await accountExists(accountId)).toBe(false);
  });

  test('a failure that is not an auth outage still throws the plain error', async () => {
    const { accountId } = await seed();
    failBoxRemove = true;
    boxRemoveError = Object.assign(new Error('boom'), { statusCode: 500 });

    const err = await deleteAccountImmediately(accountId, accountId).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).not.toBeInstanceOf(BillingError);
    expect((err as Error).message).toContain('could not be removed');
  });

  test('a repo the git host will not delete keeps the account; the retry finishes', async () => {
    const { accountId, managed } = await seed();
    failRepoDelete = true;

    await expect(deleteAccountImmediately(accountId, accountId)).rejects.toThrow('git host unavailable');
    expect(await accountExists(accountId)).toBe(true);

    failRepoDelete = false;
    await deleteAccountImmediately(accountId, accountId);
    expect(await accountExists(accountId)).toBe(false);
    expect(deletedRepos).toEqual([`repo-${managed}`]);
  });
});

// One case per phase of deleteAccountExternalStores, called directly instead of
// through the whole deletion flow (KRTX-4566: pinned before the split into
// named phases; they must hold after it unchanged).
describe('deleteAccountExternalStores phases', () => {
  test('parked boxes: this step removes the stopped and archived boxes; the running one stays with the reclaim', async () => {
    const { accountId, boxes } = await seed();

    await deleteAccountExternalStores(accountId);

    expect(removedBoxes.sort()).toEqual(
      boxes.filter((b) => b.status !== 'active').map((b) => b.externalId).sort(),
    );
  });

  test('workspace volumes: deletes the volume every session metadata records, by its session', async () => {
    const { accountId, managed } = await seed();
    const withVolume = `erasure-volume-${accountId}`;
    await db.execute(sql`
      INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, status, metadata)
      VALUES (${withVolume}, ${accountId}::uuid, ${managed}::uuid, 'br-volume', 'running',
              ${JSON.stringify({ workspace_volume: { name: `kws-${withVolume}`, location: null } })}::jsonb)`);

    await deleteAccountExternalStores(accountId);

    expect(deletedVolumes).toEqual([withVolume]);
  });

  test('project stores: every project loses its session files, only the managed repo is deleted', async () => {
    const { accountId, managed, connected } = await seed();

    await deleteAccountExternalStores(accountId);

    expect([...bucket].filter((key) => key.startsWith(managed) || key.startsWith(connected))).toEqual([]);
    expect(deletedRepos).toEqual([`repo-${managed}`]);
  });
});
