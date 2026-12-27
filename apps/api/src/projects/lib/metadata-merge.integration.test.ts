import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, accounts, projects, type Database } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import {
  metadataClearSubtreeKey,
  metadataMerge,
  metadataMergeGitSeed,
  metadataMergeSubtree,
  stampProjectOnboardingOnce,
} from '../../workspaces/rows';
import { activateWithCas } from '../provider-transition/provider-transition-activate';
import {
  ACTIVE_EXTERNAL_ID_META_KEY, ACTIVE_SNAPSHOT_NAME_META_KEY, PIN_META_KEY, readActiveRouting,
} from '../provider-transition/provider-transition-routing';
import {
  acquireLease,
  reserveSwitchTransition,
} from '../provider-transition/provider-transition-store';

// DB-backed behavior of the atomic metadata merge. Runs in the `db-suites`
// lane of `pnpm test` against a throwaway migrated database. The no-RMW rule
// itself is a type: a project write's `metadata` is SQL (`ProjectRowSet`,
// workspaces/rows.ts).

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = !!DB_URL;
const d = RUN ? describe : describe.skip;

let db: Database;
let accountId: string;

async function freshProject(): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({ splitPending: true, accountId, name: 'meta', repoUrl: 'https://example.test/r.git', metadata: {} })
    .returning();
  return row!.projectId;
}

async function readMeta(projectId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId)).limit(1);
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

/** Reserve a switch (gen=1) and activate it, pinning the project to `provider`. */
async function pinProject(projectId: string, provider: string, snapshotName: string): Promise<void> {
  const res = await reserveSwitchTransition(db, {
    accountId,
    sourceProvider: 'platinum',
    identity: { projectId, targetProvider: provider, commitSha: 'c1', baseRuntimeIdentity: 'kortix-default-r1', snapshotName },
  });
  const out = await activateWithCas(db, {
    projectId,
    transitionId: res.row.transitionId,
    targetProvider: provider,
    generation: res.row.generation!,
    snapshotName,
    externalTemplateId: 'tpl_pinned',
    now: new Date(),
  });
  expect(out.activated).toBe(true);
}

beforeAll(async () => {
  if (!RUN) return;
  db = createDb(DB_URL!);
  const [acct] = await db.insert(accounts).values({ name: 'meta-merge-test' }).returning();
  accountId = acct!.accountId;
});

afterAll(async () => {
  if (!RUN) return;
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

d('atomic merge preserves the routing pin (throwaway Postgres)', () => {
  test('a metadata writer holding a PRE-activation snapshot does NOT revert the pin', async () => {
    const projectId = await freshProject();
    const snap = 'kortix-ppwarm-aaaa1111-deadbeefcafe';

    // A racy writer reads the (empty) metadata BEFORE the pin is activated…
    const staleSnapshot = await readMeta(projectId);
    expect(staleSnapshot[PIN_META_KEY]).toBeUndefined();

    // …the pin is activated in the gap…
    await pinProject(projectId, 'platinum', snap);
    expect((await readActiveRouting(db, projectId))?.activeProvider).toBe('platinum');

    // …and the racy writer now persists its change via the SQL-side atomic merge.
    // Under the OLD whole-object RMW (metadata = {...staleSnapshot, triggers_paused})
    // the pin would be reverted; the merge reads the CURRENT row instead.
    await db
      .update(projects)
      .set({ metadata: metadataMerge({ triggers_paused: true }), updatedAt: new Date() })
      .where(eq(projects.projectId, projectId));

    const after = await readMeta(projectId);
    expect(after[PIN_META_KEY]).toBe('platinum'); // pin SURVIVED
    expect(after[ACTIVE_EXTERNAL_ID_META_KEY]).toBe('tpl_pinned');
    expect(after[ACTIVE_SNAPSHOT_NAME_META_KEY]).toBe(snap);
    expect(after.triggers_paused).toBe(true); // and the writer's change landed
    expect((await readActiveRouting(db, projectId))?.activeProvider).toBe('platinum');
  });

  test('the delete-key path removes a key while preserving the pin', async () => {
    const projectId = await freshProject();
    await pinProject(projectId, 'platinum', 'kortix-ppwarm-bbbb2222-000011112222');
    await db.update(projects).set({ metadata: metadataMerge({ triggers_paused: true }) }).where(eq(projects.projectId, projectId));

    await db.update(projects).set({ metadata: metadataMerge({}, ['triggers_paused']) }).where(eq(projects.projectId, projectId));

    const after = await readMeta(projectId);
    expect(after.triggers_paused).toBeUndefined(); // deleted
    expect(after[PIN_META_KEY]).toBe('platinum'); // pin preserved
  });

  test('nested experimental toggles never clobber each other or the pin, and cleanup drops the empty object', async () => {
    const projectId = await freshProject();
    await pinProject(projectId, 'platinum', 'kortix-ppwarm-cccc3333-000011112222');

    // Two DIFFERENT experimental sub-keys — a shallow `||` of the whole
    // `experimental` object would lose one; the nested merge keeps both.
    await db.update(projects).set({ metadata: metadataMergeSubtree('experimental', { agent_tunnel: true }) }).where(eq(projects.projectId, projectId));
    await db.update(projects).set({ metadata: metadataMergeSubtree('experimental', { llm_gateway: false }) }).where(eq(projects.projectId, projectId));

    let meta = await readMeta(projectId);
    expect(meta.experimental).toEqual({ agent_tunnel: true, llm_gateway: false });
    expect(meta[PIN_META_KEY]).toBe('platinum');

    // Clear one sub-key → the other + the pin remain.
    await db.update(projects).set({ metadata: metadataClearSubtreeKey('experimental', 'agent_tunnel') }).where(eq(projects.projectId, projectId));
    meta = await readMeta(projectId);
    expect(meta.experimental).toEqual({ llm_gateway: false });

    // Clear the last sub-key → the whole `experimental` object is dropped, pin intact.
    await db.update(projects).set({ metadata: metadataClearSubtreeKey('experimental', 'llm_gateway') }).where(eq(projects.projectId, projectId));
    meta = await readMeta(projectId);
    expect(meta.experimental).toBeUndefined();
    expect(meta[PIN_META_KEY]).toBe('platinum');
  });

  test('the provision seed write merges git NESTED: metadata.git.managed survives (KRTX-4626)', async () => {
    // The provision insert writes metadata.git with managed/url/auth, then the
    // post-seed write persists the verified seed state. A shallow top-level
    // patch of the whole `git` object (metadataMerge({ git: { seed } })) wipes
    // those siblings — every seeded workspace then served `metadata.git`
    // without `managed` and the CLI read the managed repo as unmanaged.
    const projectId = await freshProject();
    const seededGit = {
      managed: true,
      url: 'https://github.com/managed-kortix/demo.git',
      provider: 'kortix-managed',
      auth: { method: 'project_secret', ref: 'ref_1' },
    };
    await db.update(projects).set({ metadata: metadataMerge({ git: seededGit }) }).where(eq(projects.projectId, projectId));

    // The OLD post-seed expression, kept here as the defect's witness.
    await db.update(projects).set({ metadata: metadataMerge({ default_agent: 'mykortix', git: { seed: { seeded: true, reason: 'seeded' } } }) }).where(eq(projects.projectId, projectId));
    const wiped = await readMeta(projectId);
    expect((wiped.git as Record<string, unknown>).managed).toBeUndefined();

    // Redo the insert state and run the SHIPPED write expression (the same
    // helper seedProvisionedRepo calls): the nested merge keeps managed/url/auth,
    // lands the seed, and the disjoint top-level default_agent patch rides the
    // same write.
    await db.update(projects).set({ metadata: metadataMerge({ git: seededGit }) }).where(eq(projects.projectId, projectId));
    await db
      .update(projects)
      .set({ metadata: metadataMergeGitSeed({ seeded: true, reason: 'seeded' }, { default_agent: 'mykortix' }) })
      .where(eq(projects.projectId, projectId));

    const after = await readMeta(projectId);
    const git = after.git as Record<string, unknown>;
    expect(git.managed).toBe(true);
    expect(git.url).toBe(seededGit.url);
    expect(git.auth).toEqual(seededGit.auth);
    expect(git.seed).toEqual({ seeded: true, reason: 'seeded' });
    expect(after.default_agent).toBe('mykortix');
  });

  test('the generation CAS still rejects a stale activation (unchanged by the merge conversion)', async () => {
    const projectId = await freshProject();
    const snap1 = 'kortix-ppwarm-dddd4444-000011112222';
    const first = await reserveSwitchTransition(db, {
      accountId,
      sourceProvider: 'platinum',
      identity: { projectId, targetProvider: 'platinum', commitSha: 'c1', baseRuntimeIdentity: 'kortix-default-r1', snapshotName: snap1 },
    });
    // A newer request bumps the project generation to 2 (supersedes gen 1).
    await reserveSwitchTransition(db, {
      accountId,
      sourceProvider: 'platinum',
      identity: { projectId, targetProvider: 'platinum', commitSha: 'c2', baseRuntimeIdentity: 'kortix-default-r1', snapshotName: 'kortix-ppwarm-dddd4444-333344445555' },
    });

    const out = await activateWithCas(db, {
      projectId,
      transitionId: first.row.transitionId,
      targetProvider: 'platinum',
      generation: first.row.generation!, // stale (1) vs recorded (2)
      snapshotName: snap1,
      externalTemplateId: 'tpl_stale',
      now: new Date(),
    });
    expect(out.activated).toBe(false);
    expect(out.reason).toBe('lost_cas');
    expect((await readActiveRouting(db, projectId))?.activeProvider).toBeNull(); // pin untouched
  });

  test('the lease-epoch fence still rejects a zombie activation at a matching generation', async () => {
    const projectId = await freshProject();
    const snap = 'kortix-ppwarm-eeee5555-000011112222';
    const res = await reserveSwitchTransition(db, {
      accountId,
      sourceProvider: 'platinum',
      identity: { projectId, targetProvider: 'platinum', commitSha: 'c1', baseRuntimeIdentity: 'kortix-default-r1', snapshotName: snap },
    });
    // A live owner acquires the lease, bumping the epoch to 1.
    const leased = await acquireLease(db, res.row.transitionId, 10 * 60 * 1000);
    expect(leased?.leaseEpoch).toBe(1);

    // A zombie drive still carrying epoch 0 tries to activate at the SAME generation.
    const out = await activateWithCas(db, {
      projectId,
      transitionId: res.row.transitionId,
      targetProvider: 'platinum',
      generation: res.row.generation!,
      snapshotName: snap,
      externalTemplateId: 'tpl_zombie',
      now: new Date(),
      leaseEpoch: 0, // stale
    });
    expect(out.activated).toBe(false);
    expect(out.reason).toBe('lost_lease');
    expect((await readActiveRouting(db, projectId))?.activeProvider).toBeNull(); // pin untouched
  });
});

/** Resolves once a backend of this database waits on a lock (bounded at 10 s). */
async function lockWaiterAppears(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await Bun.sleep(20);
  }
  throw new Error('no statement waited on the project row lock');
}

// KRTX-5732: the request that stamps onboarding complete starts the onboarding
// chat, so exactly one request may stamp it, however many tabs finish at once.
d('the onboarding stamp is written once (throwaway Postgres)', () => {
  test('a second stamp waiting on the row lock finds it stamped and writes nothing', async () => {
    const projectId = await freshProject();
    let second: ReturnType<typeof stampProjectOnboardingOnce> | undefined;
    const first = await db.transaction(async (tx) => {
      const row = await stampProjectOnboardingOnce(projectId, tx);
      // The other tab's request, on its own connection: it blocks on the row
      // lock this transaction holds, then re-checks its WHERE on our row.
      second = stampProjectOnboardingOnce(projectId, db);
      await lockWaiterAppears();
      return row;
    });
    const stampedAt = first?.metadata?.onboarding_completed_at;
    expect(typeof stampedAt).toBe('string');
    expect(await second).toBeNull();
    expect((await readMeta(projectId)).onboarding_completed_at).toBe(stampedAt);
  });

  test('eight stamps at once: one wins, and an existing stamp is never replaced', async () => {
    const projectId = await freshProject();
    const rows = await Promise.all(Array.from({ length: 8 }, () => stampProjectOnboardingOnce(projectId, db)));
    const winners = rows.filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    const stampedAt = winners[0]!.metadata?.onboarding_completed_at;
    expect(await stampProjectOnboardingOnce(projectId, db)).toBeNull();
    expect((await readMeta(projectId)).onboarding_completed_at).toBe(stampedAt);
  });

  test('the stamp keeps the routing pin and every other key', async () => {
    const projectId = await freshProject();
    await pinProject(projectId, 'platinum', 'kortix-ppwarm-ffff6666-123412341234');
    await db.update(projects).set({ metadata: metadataMerge({ default_agent: 'kortix' }) }).where(eq(projects.projectId, projectId));
    const before = await readMeta(projectId);

    expect(await stampProjectOnboardingOnce(projectId, db)).not.toBeNull();
    const after = await readMeta(projectId);
    expect(after).toEqual({ ...before, onboarding_completed_at: after.onboarding_completed_at });
  });
});
