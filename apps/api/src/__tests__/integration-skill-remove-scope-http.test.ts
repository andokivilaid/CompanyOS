/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): `POST skills/remove` applies the agent
 * and skill write scope (`hiddenResourcesForWrite`) on a workspace served
 * from git and on one served from its config volume.
 *
 * Each workspace registers the skill `notes` at `skills/notes`, in the store
 * that serves it. A grant on `notes` names the owner and IN, a project
 * manager. OUT, another project manager, is scoped out of `notes`. Both
 * managers are account members, so the scope applies to them.
 * - OUT removing `skills/notes` gets the answer for a folder no skill
 *   registers (400 `Not a project skill folder`), the same as for
 *   `skills/nothing`. Nothing is written: the git tip stays, and on the
 *   volume no write call is made and the head still holds the SKILL.md.
 * - IN removes it: 200, and the store that serves the workspace no longer
 *   holds the SKILL.md.
 * - The owner removes it: 200, the same read-back.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, git, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql } = await import('drizzle-orm');
const { accountMembers, projectMembers } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { createAccountToken } = await import('../repositories/account-tokens');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const SKILL = 'skills/notes/SKILL.md';
/** The config both stores hold: `MANIFEST` with the skill `notes` registered, and its SKILL.md. */
const REGISTERED: Record<string, string> = {
  'kortix.yaml': `${MANIFEST}skills:\n  notes: skills/notes\n`,
  [SKILL]: '---\nname: notes\ndescription: Synthetic notes.\n---\n\nSynthetic.\n',
};
const NOT_A_SKILL = { status: 400, body: { error: 'Not a project skill folder' } };

const fake = fakePlatinum();
const cache = createLocalGitUpstream('skill-remove-scope');
const { root, tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-skill-remove-scope-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-skill-remove-scope-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

type Store = 'git' | 'volume';
type Who = 'OWNER' | 'IN' | 'OUT';

/** A project manager of `w` who is an account member (the scope applies), with an account token. */
async function manager(w: Workspace): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${`srs-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member' });
  await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: 'manager' });
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-skill-remove-scope' })).secretKey;
  return { userId, token };
}

/**
 * A workspace that registers `notes` in the store that serves it, the
 * managers IN and OUT, and a grant on `notes` to the owner and IN.
 */
async function scoped(store: Store) {
  const w = store === 'volume' ? await workspace('on', { volume: REGISTERED }) : await workspace('off', { main: REGISTERED });
  const people = { IN: await manager(w), OUT: await manager(w) };
  for (const principalId of [w.owner, people.IN.userId]) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  const tokens: Record<Who, string> = { OWNER: w.token, IN: people.IN.token, OUT: people.OUT.token };
  const removeAs = (who: Who, folder: string) =>
    call({ ...w, token: tokens[who] }, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder, confirm: true });
  return { w, removeAs };
}

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const volumeHead = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;

/** Whether the store that serves `w` holds `path` at its head (the volume head, or git's `main`). */
function holds(store: Store, w: Workspace, path: string): boolean {
  if (store === 'volume') return volumeOf(w).get(volumeHead(w))!.has(path);
  return git(root, '--git-dir', w.bare, 'ls-tree', '-r', '--name-only', 'refs/heads/main').split('\n').includes(path);
}

for (const store of ['git', 'volume'] as const) {
  describe(`POST skills/remove on a workspace served from ${store}`, () => {
    test('a manager scoped out of notes gets the answer for a folder no skill registers, and notes stays', async () => {
      const { w, removeAs } = await scoped(store);
      const gitBefore = tipOf(w.bare);
      const headBefore = store === 'volume' ? volumeHead(w) : null;
      const writes = fake.writes.length;
      const hidden = await removeAs('OUT', 'skills/notes');
      const unknown = await removeAs('OUT', 'skills/nothing');
      expect(hidden).toEqual(NOT_A_SKILL);
      expect(unknown).toEqual(NOT_A_SKILL);
      expect(fake.writes.slice(writes)).toEqual([]);
      expect(tipOf(w.bare)).toBe(gitBefore);
      if (store === 'volume') expect(volumeHead(w)).toBe(headBefore!);
      expect(holds(store, w, SKILL)).toBe(true);
    });

    for (const who of ['IN', 'OWNER'] as const) {
      test(`${who === 'IN' ? 'a manager granted notes' : 'the owner'} removes it: 200, and the SKILL.md is gone`, async () => {
        const { w, removeAs } = await scoped(store);
        const removed = await removeAs(who, 'skills/notes');
        expect([removed.status, removed.body.removed]).toEqual([200, [SKILL]]);
        expect(holds(store, w, SKILL)).toBe(false);
      });
    }
  });
}
