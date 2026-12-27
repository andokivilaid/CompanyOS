/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the trigger writers save to the config
 * volume on a workspace served from it (flag `config_volume` on and a volume
 * head), as the other config writers do since P4.2 (Config Volume Plan P4.2
 * follow-up). Git is never written.
 *
 * - create, update, disable, enable and delete (`POST /triggers`,
 *   `PATCH /triggers/{slug}`, `DELETE /triggers/{slug}`): one version each,
 *   the person as author, the route's message, read back through
 *   `GET /triggers`; the activation switch writes no config;
 * - a manifest read that fails: never a save, the error's own status and
 *   code (Platinum 400, an outage 503, no kortix.yaml 409, uncompiled 503, a
 *   database error as the generic 500 without its statement);
 * - a concurrent save: read again and saved on top; a base error that
 *   persists stops after 4 saves; a save whose outcome is not known is never
 *   sent again;
 * - who may write: the route's `project.trigger.*` checks (403); a
 *   delivery-safe PATCH (`{ enabled: false }`) changes only `enabled`, so an
 *   agent that holds only `project.trigger.update` (and may automerge)
 *   disables a `change_request.merged` trigger (200), and a disable of a
 *   hand-written prompt that looks like a secret saves (200); a prompt PATCH
 *   still asks the source's actions at the route (a person: 403; an agent
 *   session: held for a person, 202, P4.4); an agent session's
 *   save is authored by the agent, labeled with its name; on the volume a
 *   prompt that looks like a secret answers 422 `config_secret_detected` (git
 *   saves it). An agent session saves on a served workspace only when it may
 *   automerge (P4.4): the flag `change_request_automerge` on and
 *   `project.config.automerge` held; else its change waits for a person
 *   (202, `integration-config-held-changes.test.ts`);
 * - a create whose save outcome is not known plans once and runs no runtime
 *   write (no runtime row, space, session access or follow);
 * - a served workspace resolves no git credential: the writers, the `default`
 *   agent read from the volume (never the `metadata.default_agent` mirror),
 *   and manual fire, dry run and replay, which ask about that agent.
 *
 * With the flag off, the flows cover the same routes (tests/spec/end-to-end.md):
 * TRG-2 (create), TRG-3 (update, disable), TRG-4 (delete), TRG-11 (who may
 * write, activation), TRG-13 (edge cases, activation), TRG-20 (webhook
 * create and update, activation).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { insertIntoView } = await import('./helpers/compat-views');
const { and, eq, sql } = await import('drizzle-orm');
const { accountMembers, changeRequests, configVersionPaths, projects, projectTriggerExecutions, projectTriggerRuntime, projectTriggerSessionAccessGrants, triggerWatchers } = await import('@kortix/db');
const { parse: parseYaml } = await import('yaml');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const applyChange = await import('../projects/config-source/apply-change');
const compiled = await import('../projects/config-volume/compiled');
const { manifestRetry } = await import('../connectors/manifest-mutation');
const gitAuth = await import('../projects/lib/git');
const agentAccess = await import('../projects/lib/http-agent-access');
const fireNow = await import('../projects/lib/trigger-fire-now');
const triggerSpace = await import('../projects/lib/trigger-space');
const sessionAccess = await import('../projects/trigger-session-access');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-triggers');
const { tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-triggers-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
// The retrying funnel waits 50–100 ms × the attempt between its attempts: no real wait either.
const retryWait = spyOn(manifestRetry, 'sleep').mockImplementation(async () => undefined);
/** The spies one test installs, restored after it. */
const testSpies: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-triggers');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
  for (const spy of testSpies.splice(0)) spy.mockRestore();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  retryWait.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const yamlAtHead = (w: Workspace) => {
  const content = volumeOf(w).get(headOf(w))!.get('kortix.yaml')!;
  return typeof content === 'string' ? content : new TextDecoder().decode(content);
};
const plansSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'plan');
const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
/** The trigger entry `slug` in kortix.yaml at the volume head, as parsed YAML. */
const entryAtHead = (w: Workspace, slug: string) =>
  ((parseYaml(yamlAtHead(w)) as { triggers: Array<Record<string, unknown>> }).triggers.find((t) => t.slug === slug) ?? null);
const as = (w: Workspace, token: string): Workspace => ({ ...w, token });
async function authorOf(w: Workspace, versionId: string) {
  const [row] = await db
    .select({ kind: configVersionPaths.authorKind, id: configVersionPaths.authorId, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return row ?? null;
}
/** The slugs `GET /triggers` lists, and each one's `enabled`. */
async function listed(w: Workspace): Promise<Record<string, boolean>> {
  const r = await call(w, 'GET', `/v1/projects/${w.projectId}/triggers`);
  expect(r.status).toBe(200);
  return Object.fromEntries((r.body.triggers as Array<{ slug: string; enabled: boolean }>).map((t) => [t.slug, t.enabled]));
}

const triggers = (w: Workspace, rest = '') => `/v1/projects/${w.projectId}/triggers${rest}`;
const CREATE = { name: 'side-new', type: 'cron', cron: '0 10 * * *', prompt_template: 'synthetic new' };

/** Each trigger writer through its route: what it sends, its status, its message, and what kortix.yaml shows after. */
const WRITERS: Array<{ name: string; flow: string; run: (w: Workspace) => ReturnType<typeof call>; status: number; message: string; shows: (yaml: string) => boolean }> = [
  { name: 'create', flow: 'TRG-2', run: (w) => call(w, 'POST', triggers(w), CREATE), status: 201, message: 'chore: add trigger side-new', shows: (y) => y.includes('slug: side-new') },
  {
    name: 'update',
    flow: 'TRG-3',
    run: (w) => call(w, 'PATCH', triggers(w, '/side-cron'), { prompt_template: 'synthetic updated' }),
    status: 200,
    message: 'chore: update trigger side-cron',
    shows: (y) => y.includes('synthetic updated'),
  },
  {
    name: 'disable',
    flow: 'TRG-3',
    run: (w) => call(w, 'PATCH', triggers(w, '/side-cron'), { enabled: false }),
    status: 200,
    message: 'chore: update trigger side-cron',
    shows: (y) => /slug: side-cron[\s\S]*enabled: false/.test(y),
  },
  { name: 'delete', flow: 'TRG-4', run: (w) => call(w, 'DELETE', triggers(w, '/side-cron')), status: 200, message: 'chore: delete trigger side-cron', shows: (y) => !y.includes('side-cron') },
];

describe('each trigger writer, flag on: one version on the volume, the person as author, read back, git unchanged', () => {
  for (const writer of WRITERS) {
    test(`${writer.name}: ${writer.status}, one version "${writer.message}"`, async () => {
      const w = await workspace('on');
      const gitBefore = tipOf(w.bare);
      const base = headOf(w);
      const versions = volumeOf(w).size;
      const mark = fake.writes.length;
      const r = await writer.run(w);
      if (r.status !== writer.status) throw new Error(`${writer.name}: ${r.status} ${JSON.stringify(r.body)}`);
      expect(volumeOf(w).size).toBe(versions + 1);
      expect(plansSince(mark).length).toBe(1);
      expect(plansSince(mark)[0]!.base_id).toBe(base);
      expect(writer.shows(yamlAtHead(w))).toBe(true);
      expect(fake.messages.get(headOf(w))).toBe(writer.message);
      expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'person', id: w.owner, message: writer.message });
      expect(tipOf(w.bare)).toBe(gitBefore);
    });
  }

  test('read back through GET /triggers: create, disable, enable, delete', async () => {
    const w = await workspace('on');
    expect(await listed(w)).toEqual({ 'side-hook': true, 'side-cron': true });
    expect((await call(w, 'POST', triggers(w), CREATE)).status).toBe(201);
    expect(await listed(w)).toEqual({ 'side-hook': true, 'side-cron': true, 'side-new': true });
    expect((await call(w, 'PATCH', triggers(w, '/side-new'), { enabled: false })).status).toBe(200);
    expect((await listed(w))['side-new']).toBe(false);
    expect((await call(w, 'PATCH', triggers(w, '/side-new'), { enabled: true })).status).toBe(200);
    expect((await listed(w))['side-new']).toBe(true);
    expect((await call(w, 'DELETE', triggers(w, '/side-new'))).status).toBe(200);
    expect(await listed(w)).toEqual({ 'side-hook': true, 'side-cron': true });
  });

  test('the activation switch writes no config: 200 paused, no version, git unchanged', async () => {
    const w = await workspace('on');
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await call(w, 'PATCH', triggers(w, '/activation'), { paused: true });
    expect(r.status).toBe(200);
    expect(r.body.triggers_paused).toBe(true);
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
    expect(tipOf(w.bare)).toBe(gitBefore);
  });
});

/** Text of a real driver error: Postgres refuses the cast, and the error carries the statement and this parameter. */
const DB_MARKER = 'synthetic-db-marker';
/** A compiled read that meets a real database error (`DrizzleQueryError`, its cause a `PostgresError`). */
async function failingQuery(): Promise<never> {
  await db.execute(sql`select ${DB_MARKER}::uuid`);
  throw new Error('the failing query answered');
}

describe('a manifest read that fails on the volume: no blank manifest, nothing saved, the error reaches the client', () => {
  const CASES: Array<{ name: string; arrange: (w: Workspace) => void; answer: { status: number; body: Record<string, unknown> } }> = [
    { name: 'Platinum refuses the read with 400', arrange: () => fake.inject(/kortix\.yaml/, 400, 'bad_request', 1000), answer: { status: 400, body: { code: 'bad_request' } } },
    { name: 'Platinum fails the read with 500', arrange: () => fake.inject(/kortix\.yaml/, 500, 'internal', 1000), answer: { status: 503, body: { code: 'config_volume_unavailable' } } },
    {
      name: 'the head version holds no kortix.yaml',
      arrange: (w) => volumeOf(w).get(headOf(w))!.delete('kortix.yaml'),
      answer: { status: 409, body: { error: 'The workspace config has no kortix.yaml.', code: 'config_volume_no_manifest' } },
    },
    {
      name: 'the compiled read meets a database error',
      arrange: () => void testSpies.push(spyOn(compiled, 'readCompiledConfig').mockImplementation(failingQuery)),
      answer: { status: 500, body: { error: true, message: 'Internal server error', status: 500 } },
    },
    {
      name: 'the head version stays uncompiled (each compile stores nothing)',
      arrange: () => void testSpies.push(spyOn(compiled, 'compileConfigVersion').mockImplementation(async () => undefined as never)),
      answer: { status: 503, body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' } },
    },
  ];
  for (const writer of WRITERS.filter((x) => x.name !== 'disable')) {
    for (const c of CASES) {
      test(`${writer.name}: ${c.name}: ${c.answer.status}, nothing planned, git unchanged`, async () => {
        const w = await workspace('on');
        const gitBefore = tipOf(w.bare);
        const base = headOf(w);
        c.arrange(w);
        const mark = fake.writes.length;
        const r = await writer.run(w);
        expect(r).toMatchObject(c.answer);
        // No answer carries a statement or its parameters (KRTX-3422).
        expect(JSON.stringify(r.body)).not.toMatch(/Failed query|synthetic-db-marker/);
        expect(fake.writes.slice(mark)).toEqual([]);
        expect(headOf(w)).toBe(base);
        expect(tipOf(w.bare)).toBe(gitBefore);
      });
    }
  }
});

describe('conflicts and unknown outcomes', () => {
  const OTHER = `${MANIFEST}# another writer\n`;

  test('kortix.yaml changes between read and save: the trigger create reads again and saves on top, 201', async () => {
    const w = await workspace('on');
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'kortix.yaml': OTHER });
    };
    const r = await call(w, 'POST', triggers(w), CREATE);
    expect(r.status).toBe(201);
    expect(other).not.toBeNull();
    expect(headOf(w)).not.toBe(other!);
    expect(yamlAtHead(w)).toContain('# another writer');
    expect(yamlAtHead(w)).toContain('slug: side-new');
  });

  test('a base error that persists: the trigger update stops after 4 saves with its 409, nothing saved, 3 waits on the fake clock', async () => {
    const w = await workspace('on');
    const base = headOf(w);
    const apply = spyOn(applyChange, 'applyConfigChange').mockImplementation(
      async () => ({ status: 'refused', http_status: 400, code: 'config_base_unknown', error: 'synthetic' }) as never,
    );
    testSpies.push(apply);
    retryWait.mockClear();
    const r = await call(w, 'PATCH', triggers(w, '/side-cron'), { enabled: false });
    expect(r).toEqual({ status: 409, body: { error: 'kortix.yaml changed 4 times while trigger side-cron was being updated. Retry the command.' } });
    expect(apply).toHaveBeenCalledTimes(4);
    expect(retryWait).toHaveBeenCalledTimes(3);
    expect(headOf(w)).toBe(base);
  });

  test('a create whose save outcome is not known: 503 config_save_unknown, one plan, no runtime row, no space, no session access, no follow, no setup gate', async () => {
    const w = await workspace('on');
    const spaceSet = spyOn(triggerSpace, 'setTriggerSpace');
    const accessSet = spyOn(sessionAccess, 'setTriggerSessionAccess');
    testSpies.push(spaceSet, accessSet);
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await call(w, 'POST', triggers(w), CREATE);
    expect(r).toMatchObject({ status: 503, body: { code: 'config_save_unknown' } });
    // The save is sent once: the route does not plan it again.
    expect(plansSince(mark)).toHaveLength(1);
    expect(spaceSet).not.toHaveBeenCalled();
    expect(accessSet).not.toHaveBeenCalled();
    const grants = await db
      .select({ id: projectTriggerSessionAccessGrants.grantId })
      .from(projectTriggerSessionAccessGrants)
      .where(and(eq(projectTriggerSessionAccessGrants.projectId, w.projectId), eq(projectTriggerSessionAccessGrants.slug, 'side-new')));
    expect(grants).toEqual([]);
    const runtime = await db
      .select({ slug: projectTriggerRuntime.slug })
      .from(projectTriggerRuntime)
      .where(and(eq(projectTriggerRuntime.projectId, w.projectId), eq(projectTriggerRuntime.slug, 'side-new')));
    expect(runtime).toEqual([]);
    const followers = await db
      .select({ userId: triggerWatchers.userId })
      .from(triggerWatchers)
      .where(and(eq(triggerWatchers.projectId, w.projectId), eq(triggerWatchers.slug, 'side-new')));
    expect(followers).toEqual([]);
  });

  test('every commit call answers 503: the trigger delete answers 503 config_save_unknown, the save is never sent again', async () => {
    const w = await workspace('on');
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await call(w, 'DELETE', triggers(w, '/side-cron'));
    expect(r).toMatchObject({ status: 503, body: { code: 'config_save_unknown', error: expect.any(String) } });
    // One save: one plan and its three commit calls (P4.1's own repeats); the funnel reads and saves nothing more.
    expect(plansSince(mark).length).toBe(1);
    expect(commitsSince(mark).length).toBe(3);
  });
});

/** A new member of `w`'s account with the Manager's actions on `w`'s project except `without`, and its bearer. */
async function memberWithout(w: Workspace, without: string | string[]): Promise<string> {
  const drop = typeof without === 'string' ? [without] : without;
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`cvwt-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false }]);
  const roleId = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${roleId}, ${w.accountId}, ${`cvwt-${roleId.slice(0, 8)}`}, 'Synthetic role', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${roleId}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager'
       and rp.action not in (select jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb))`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  clearAuthorizeCaches();
  return (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-member' })).secretKey;
}

/** The 403 a permission check answers (`buildDenialError`): the action the role lacks. */
const denied = (action: string) => ({ status: 403, body: { error: true, code: 'project_role_insufficient', action } });

describe('who may write, flag on', () => {
  const RIGHTS: Array<{ action: string; run: (w: Workspace) => ReturnType<typeof call> }> = [
    { action: 'project.trigger.create', run: (w) => call(w, 'POST', triggers(w), CREATE) },
    { action: 'project.trigger.update', run: (w) => call(w, 'PATCH', triggers(w, '/side-cron'), { enabled: false }) },
    { action: 'project.trigger.delete', run: (w) => call(w, 'DELETE', triggers(w, '/side-cron')) },
  ];
  for (const right of RIGHTS) {
    test(`a member without ${right.action}: 403 naming it, nothing planned`, async () => {
      const w = await workspace('on');
      const writer = as(w, await memberWithout(w, right.action));
      const base = headOf(w);
      const mark = fake.writes.length;
      expect(await right.run(writer)).toMatchObject(denied(right.action));
      expect(headOf(w)).toBe(base);
      expect(fake.writes.slice(mark)).toEqual([]);
    });
  }

  test('a member who holds the right: the version names that member as author', async () => {
    const w = await workspace('on');
    const writer = as(w, await memberWithout(w, 'project.trigger.fire'));
    const r = await call(writer, 'PATCH', triggers(w, '/side-cron'), { enabled: false });
    expect(r.status).toBe(200);
    const author = await authorOf(w, headOf(w));
    expect(author?.kind).toBe('person');
    expect(author?.id).not.toBe(w.owner);
  });

  /** An agent session of `worker` on `w` whose grant holds only `permissions`, and its bearer. */
  async function agentSession(w: Workspace, permissions: string[]) {
    const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvwt');
    const token = await createAccountToken({
      accountId: w.accountId,
      userId: writers.ownerId,
      projectId: w.projectId,
      sessionId: writers.sessionId,
      name: 'synthetic-trigger-session',
      agentGrant: { agent: 'worker', permissions, connectors: [], env: [], apps: [] },
      serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }),
    });
    return { sessionId: writers.sessionId, writer: as(w, token.secretKey) };
  }

  /** Turn `change_request_automerge` on for `w`: an agent session saves on a served workspace only when it may automerge (P4.4). */
  async function agentsMayAutomerge(w: Workspace) {
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
  }

  /** A disable by `writer` on `w`: 200, one version, and the entry `slug` differs from before only in `enabled: false`. */
  async function disablesInPlace(w: Workspace, writer: Workspace, slug: string) {
    const before = entryAtHead(w, slug);
    expect(before).not.toBeNull();
    const versions = volumeOf(w).size;
    const mark = fake.writes.length;
    const r = await call(writer, 'PATCH', triggers(w, `/${slug}`), { enabled: false });
    expect(r).toMatchObject({ status: 200 });
    expect(commitsSince(mark)).toHaveLength(1);
    expect(volumeOf(w).size).toBe(versions + 1);
    expect(entryAtHead(w, slug)).toEqual({ ...before, enabled: false });
  }

  test('an API-rendered change_request trigger, disabled by an agent session that holds project.trigger.update and may automerge: 200, one version, only enabled changed', async () => {
    const w = await workspace('on');
    const made = await call(w, 'POST', triggers(w), { name: 'side-merged', type: 'change_request', prompt_template: 'synthetic merged' });
    if (made.status !== 201) throw new Error(`create: ${made.status} ${JSON.stringify(made.body)}`);
    await agentsMayAutomerge(w);
    // No project.gitops.read: the disable asks no source action.
    const { writer } = await agentSession(w, ['project.trigger.update', 'project.config.automerge']);
    await disablesInPlace(w, writer, 'side-merged');
  });

  test('a hand-written log trigger on change_request.merged, disabled by an agent session that holds project.trigger.update and may automerge: 200, one version, only enabled changed', async () => {
    // A delivery-safe PATCH changes only its own keys: the volume sees no source change and asks no source action.
    const MERGED = `${MANIFEST}  - slug: side-merged\n    type: log\n    events: [change_request.merged]\n    prompt: synthetic\n`;
    const w = await workspace('on', { volume: { 'kortix.yaml': MERGED } });
    await agentsMayAutomerge(w);
    const { writer } = await agentSession(w, ['project.trigger.update', 'project.config.automerge']);
    await disablesInPlace(w, writer, 'side-merged');
  });

  test('a PATCH of the prompt of a change_request.merged trigger: by that agent session, held for a person (202, the reason names workspace.gitops.read), nothing saved; by a person without project.gitops.read, 403 at the route', async () => {
    const MERGED = `${MANIFEST}  - slug: side-merged\n    type: log\n    events: [change_request.merged]\n    prompt: synthetic\n`;
    const w = await workspace('on', { volume: { 'kortix.yaml': MERGED } });
    const { writer } = await agentSession(w, ['project.trigger.update']);
    const base = headOf(w);
    const mark = fake.writes.length;
    const r = await call(writer, 'PATCH', triggers(w, '/side-merged'), { prompt_template: 'synthetic changed' });
    expect(r).toMatchObject({ status: 202, body: { held: true } });
    expect(r.body.error).toBeUndefined();
    expect(headOf(w)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);
    const held = await db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId));
    expect(held.map((cr) => cr.crId)).toEqual([(r.body.change_request as { cr_id: string }).cr_id]);
    expect((held[0]!.metadata as { held_change: { detail: string | null } }).held_change.detail).toMatch(/workspace\.gitops\.read/);

    // A person keeps the 403. A split-pending account has no sole workspace, so the member holds only its role here:
    // the Manager's actions without project.gitops.read and the actions that include it.
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    const person = as(w, await memberWithout(w, ['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.review.submit', 'project.review.act']));
    const refused = await call(person, 'PATCH', triggers(w, '/side-merged'), { prompt_template: 'synthetic changed' });
    expect(refused).toMatchObject({ status: 403, body: { error: true, action: 'project.gitops.read' } });
    expect(headOf(w)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);
  });

  test('a disable of a hand-written entry whose prompt looks like a secret: 200, not 422, only enabled changed', async () => {
    // Synthetic, assembled at runtime: no literal a secret scanner flags. Git accepted it before the scan existed.
    // Quoted as written by hand: a render of the whole entry writes the prompt line without quotes, a changed line.
    const token = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 5) % 26]).join('')].join('_');
    const SECRET = `${MANIFEST}  - slug: side-old\n    type: cron\n    cron: "0 8 * * *"\n    prompt: "synthetic ${token}"\n`;
    const w = await workspace('on', { volume: { 'kortix.yaml': SECRET } });
    await disablesInPlace(w, w, 'side-old');
    expect(yamlAtHead(w)).toContain(`prompt: "synthetic ${token}"`);
  });

  test('an agent session token that may automerge: the version records the author kind agent and the session id', async () => {
    const w = await workspace('on');
    await agentsMayAutomerge(w);
    const { sessionId, writer } = await agentSession(w, ['project.trigger.update', 'project.config.automerge']);
    const r = await call(writer, 'PATCH', triggers(w, '/side-cron'), { enabled: false });
    if (r.status !== 200) throw new Error(`agent session: ${r.status} ${JSON.stringify(r.body)}`);
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'agent', id: sessionId, label: 'worker', message: 'chore: update trigger side-cron' });
  });

  test('a prompt that looks like a secret: 422 config_secret_detected on the volume, nothing saved; git saves it with the flag off', async () => {
    // Synthetic, assembled at runtime: no literal a secret scanner flags.
    const token = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');
    const body = { ...CREATE, prompt_template: `synthetic ${token}` };
    const on = await workspace('on');
    const base = headOf(on);
    const mark = fake.writes.length;
    expect(await call(on, 'POST', triggers(on), body)).toMatchObject({ status: 422, body: { code: 'config_secret_detected' } });
    expect(headOf(on)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);

    const off = await workspace('off');
    expect((await call(off, 'POST', triggers(off), body)).status).toBe(201);
    expect(fileAt(off.bare, 'kortix.yaml')).toContain(token);
  });
});

describe('a served workspace resolves no git credential', () => {
  test('create (agent default), update, disable and delete save on the volume while every git credential resolve throws; with the flag off, create answers the credential failure', async () => {
    const failing = spyOn(gitAuth, 'withProjectGitAuth').mockImplementation(async () => {
      throw new Error('synthetic: no git credential');
    });
    testSpies.push(failing);
    const ran = spyOn(agentAccess, 'assertMayRunAgent');
    testSpies.push(ran);
    const w = await workspace('on');
    // The mirror names another agent than the volume's kortix.yaml (`worker`): the agent asked about is the volume's.
    await db.update(projects).set({ metadata: { experimental: { config_volume: true }, default_agent: 'synthetic-mirror-agent' } }).where(eq(projects.projectId, w.projectId));
    const gitBefore = tipOf(w.bare);
    expect((await call(w, 'POST', triggers(w), CREATE)).status).toBe(201);
    expect(ran.mock.calls.map((args) => args[3])).toEqual(['worker']);
    expect((await call(w, 'PATCH', triggers(w, '/side-new'), { prompt_template: 'synthetic updated' })).status).toBe(200);
    expect((await call(w, 'PATCH', triggers(w, '/side-new'), { enabled: false })).status).toBe(200);
    expect(yamlAtHead(w)).toContain('synthetic updated');
    expect((await call(w, 'DELETE', triggers(w, '/side-new'))).status).toBe(200);
    expect(yamlAtHead(w)).not.toContain('side-new');
    expect(failing).not.toHaveBeenCalled();
    expect(tipOf(w.bare)).toBe(gitBefore);

    const off = await workspace('off');
    const refused = await call(off, 'POST', triggers(off), { ...CREATE, agent: 'worker' });
    expect(refused).toMatchObject({ status: 400, body: { error: 'synthetic: no git credential' } });
    expect(failing).toHaveBeenCalled();
  });
});

describe('manual fire, dry run and replay on a served workspace', () => {
  /** The volume's side-cron prompt differs from git's, so each answer shows which store it read. */
  const VOLUME_MANIFEST = MANIFEST.replace('    cron: "0 9 * * *"\n    prompt: synthetic\n', '    cron: "0 9 * * *"\n    prompt: synthetic volume prompt\n');

  test('they read the volume while every git credential resolve throws; with the flag off they resolve git, as before', async () => {
    const failing = spyOn(gitAuth, 'withProjectGitAuth').mockImplementation(async () => {
      throw new Error('synthetic: no git credential');
    });
    testSpies.push(failing);
    // The fire's own run is not under test here: it would start a session.
    const fired = spyOn(fireNow, 'fireTriggerNow').mockImplementation(
      async () => ({ eventId: crypto.randomUUID(), run: null, result: { outcome: 'ran', result: { status: 'queued', reason: 'synthetic' } } }) as never,
    );
    testSpies.push(fired);
    const ran = spyOn(agentAccess, 'assertMayRunAgent');
    testSpies.push(ran);
    const w = await workspace('on', { volume: { 'kortix.yaml': VOLUME_MANIFEST } });
    expect(VOLUME_MANIFEST).not.toBe(MANIFEST);
    // The mirror names another agent than the volume's kortix.yaml (`worker`): side-cron runs `default`, the volume's.
    await db.update(projects).set({ metadata: { experimental: { config_volume: true }, default_agent: 'synthetic-mirror-agent' } }).where(eq(projects.projectId, w.projectId));

    const dry = await call(w, 'POST', triggers(w, '/side-cron/fire'), { dry_run: true });
    expect(dry).toMatchObject({ status: 200, body: { dry_run: true } });
    expect(String(dry.body.rendered_prompt)).toContain('synthetic volume prompt');

    expect(await call(w, 'POST', triggers(w, '/side-cron/fire'), {})).toMatchObject({ status: 202, body: { status: 'queued' } });
    const [executionId] = await db
      .insert(projectTriggerExecutions)
      .values({
        projectId: w.projectId,
        slug: 'side-cron',
        scheduleRevision: 'synthetic',
        scheduledFor: new Date(),
        status: 'failed',
        spec: {},
        payload: { message: 'synthetic' },
        source: 'cron',
      })
      .returning({ id: projectTriggerExecutions.executionId });
    expect(await call(w, 'POST', triggers(w, `/side-cron/runs/${executionId!.id}/replay`), {})).toMatchObject({ status: 202, body: { status: 'queued' } });
    expect(fired.mock.calls.map(([input]) => [input.spec.slug, input.source])).toEqual([['side-cron', 'manual'], ['side-cron', 'cron']]);
    // Dry run, fire and replay each ask about the volume's default agent.
    expect(ran.mock.calls.map((args) => args[3])).toEqual(['worker', 'worker', 'worker']);
    expect(failing).not.toHaveBeenCalled();

    const off = await workspace('off');
    const refused = await call(off, 'POST', triggers(off, '/side-cron/fire'), { dry_run: true });
    expect(refused.status).toBe(500);
    expect(failing).toHaveBeenCalled();
  });
});
