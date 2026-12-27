/**
 * Integration test (real Postgres, a real git upstream, the real proxy turn
 * path `forwardToSandbox`, Platinum faked at `fetch`): a turn reaches the
 * session's box only after the box holds `/Project` at the session's level of
 * now (Config Volume Plan P6.1). The box's transport (its ingress, its env
 * push, its owner check) is stubbed; the re-mint, the follow and the mount
 * passes are real. The fake records every Platinum request and the forward of
 * the prompt in one ordered log.
 *
 * - The project's default branch moves (`PATCH /v1/projects/:id`): the PATCH
 *   only records the box as a pending revocation. The next turn runs the
 *   box's mount pass before the forward (`followPendingMountPass`):
 *   `/Project` is read-only when the prompt reaches the box. A pass that
 *   failed leaves the box pending too: the next turn runs the pass before the
 *   forward although its grant does not change. A turn on a box with no
 *   pending revocation and no change of level makes no provider call.
 * - A turn names `reader`, which lands nothing: the re-mint's follow remounts
 *   `/Project` read-only before the forward; a turn back to `helper`
 *   remounts it read-write before the forward.
 * - Another pass holds the box's mount lease past the prompt's budget
 *   (`setPromptFollowBudgetForTests`, a few ms), the provider does not answer
 *   within it, or the remount fails: a turn whose box still holds `/Project`
 *   above the turn's level is refused (502 `project_folder_leveling`) and
 *   logged once; the box stays a pending revocation, a pass brings it in line,
 *   and the retried turn runs. A turn whose level is above the box's mount
 *   (a raise) goes on at the deadline.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import * as realLogger from '../lib/logger';
import * as realRequestContext from '../lib/request-context';
import * as realEnvSync from '../projects/lib/sandbox-env-sync';
import * as realTitle from '../projects/session-title-generate';
import * as realBackend from '../sandbox-proxy/backend';
import * as realOwnership from '../shared/preview-ownership';

/** The box the stubbed backend answers for (`loadSandbox`), set per test. */
let record: realBackend.SandboxRecord | null = null;

/** Every warning and information line the API logged, in order. */
const warned: string[] = [];
const apiLogger = realLogger.logger;
const countingLogger = {
  ...apiLogger,
  info: (message: string, context?: Record<string, unknown>) => {
    warned.push(message);
    apiLogger.info(message, context);
  },
  warn: (message: string, context?: Record<string, unknown>) => {
    warned.push(message);
    apiLogger.warn(message, context);
  },
};
mock.module('../lib/logger', () => ({ ...realLogger, logger: countingLogger }));
mock.module('../lib/request-context', () => ({ ...realRequestContext, getTraceHeaders: () => ({}) }));
mock.module('../shared/preview-ownership', () => ({ ...realOwnership, canAccessPreviewSandbox: async () => true, canAccessSandboxSession: async () => true }));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...realEnvSync, syncSandboxEnvForPrompt: async () => {} }));
mock.module('../projects/session-title-generate', () => ({ ...realTitle, generateSessionTitleFromFirstPrompt: async () => {} }));
mock.module('../sandbox-proxy/backend', () => ({
  ...realBackend,
  loadSandbox: async () => record,
  routeSandboxIngress: () => ({ effectivePort: 8000 }),
  resolveSandboxIngress: async () => ({ url: 'http://box.invalid', headers: {} }),
  buildSandboxUpstreamHeaders: async () => ({}),
  invalidatePreviewLink: () => {},
  markSandboxUsed: () => {},
  wakeSandbox: async () => {},
}));
// Imported after the stubs above: its graph evaluates the proxy's turn path (see integration-preview-agent-authz).
const realSessionOpen = await import('../projects/session-open');
mock.module('../projects/session-open', () => ({ ...realSessionOpen, resumeStoppedSandboxByExternalId: async () => true }));

const { db } = await import('../shared/db');
const { invalidateProjectMirror } = await import('../projects/git/mirror');
const { followRepositoryAccess, retryMountRevocations, setPromptFollowBudgetForTests } = await import('../drives/service');
const { forwardToSandbox } = await import('../sandbox-proxy/routes/preview');
const { __resetPromptDedupe } = await import('../sandbox-proxy/prompt-dedupe');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { call, expectReadOnly, installFollowSuite, mountOf, person, projectRequests, runningBox } = await import('./helpers/project-folder-follow');
const { expectReadWrite, remintWorld, storedGrantOf } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-turn');

/** The forward of a prompt, as the ordered log records it. */
const FORWARD = 'FORWARD prompt';
let platinumFetch: typeof fetch;
const boxFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== 'box.invalid') return platinumFetch(input, init);
  if (url.pathname.endsWith('/prompt_async')) platinum.requests.push(FORWARD);
  return Response.json({ ok: true });
}) as typeof fetch;

beforeAll(() => {
  // After the fake Platinum (installFollowSuite): the box's own requests never reach it.
  platinumFetch = globalThis.fetch;
  globalThis.fetch = boxFetch;
});
afterAll(async () => {
  if (globalThis.fetch === boxFetch) globalThis.fetch = platinumFetch;
  setPromptFollowBudgetForTests(null);
  await cleanupFixtures();
  mock.restore();
});
beforeEach(() => {
  __resetPromptDedupe();
  setPromptFollowBudgetForTests(null);
});
afterEach(() => {
  platinum.onSandboxRequest = null;
});

/** How many times the API logged that a prompt went on before a mount pass ended. */
const budgetWarnings = () => warned.filter((message) => message.includes("did not end within the prompt's budget")).length;

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

let seq = 0;
/** A turn of `prompter` through the proxy, naming `agent` (none: the session's own). */
function prompt(w: World, box: Box, prompter: Person, agent: string | null = null): Promise<Response> {
  record = { sandboxId: box.sessionId, externalId: box.ext, sessionId: box.sessionId, agentName: 'helper', projectId: w.projectId, accountId: w.accountId, provider: 'platinum', status: 'active', baseUrl: '', serviceKey: 'svc-key' };
  seq += 1;
  const body = JSON.stringify({ ...(agent ? { agent } : {}), parts: [{ type: 'text', text: `turn ${seq}` }] });
  return forwardToSandbox(
    box.ext,
    8000,
    { kind: 'principal', userId: prompter.userId, callerSessionId: null, boundCredentialSessionId: null, sandboxAuthored: false },
    'POST',
    '/session/ses_1/prompt_async',
    '',
    new Headers({ 'content-type': 'application/json', 'idempotency-key': `turn-${seq}-${crypto.randomUUID()}` }),
    new TextEncoder().encode(body).buffer as ArrayBuffer,
    'http://localhost:3000',
  );
}

/** A box of `helper` (it lands its change on the default branch: `/Project` read-write) and a first turn, which stamps the grant. */
async function turnWorld(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const box = await runningBox(w, launcher);
  expect((await prompt(w, box, launcher)).status).toBe(200);
  platinum.reset();
  return { w, launcher, box };
}

/** The `not_before` of the box's pending revocation, or null for none. */
async function pendingOf(box: Box): Promise<string | null> {
  const rows = (await db.execute(sql`select not_before::text as at from kortix.drive_mount_revocations where sandbox_id = ${box.sessionId}`)) as unknown as Array<{ at: string }>;
  return rows[0]?.at ?? null;
}

/** The project's default branch moves to `next`, where `helper`'s change does not land: the box is only queued. */
async function moveDefaultBranch(w: World, box: Box): Promise<void> {
  await w.repo.push({ 'next.txt': 'next' }, 'the next default branch', 'next');
  invalidateProjectMirror(w.projectId);
  expect((await call(w.owner.key, 'PATCH', `/v1/projects/${w.projectId}`, { default_branch: 'next' })).status).toBe(200);
  expect(platinum.requests).toEqual([]);
  expect(await pendingOf(box)).not.toBeNull();
}

/** Another API process's mount pass holds the box's lease for a minute. */
const holdLease = (box: Box) =>
  db.execute(sql`update kortix.session_sandboxes set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('driveMountsLease', jsonb_build_object('id', 'another-pass', 'untilMs', floor(extract(epoch from now()) * 1000) + 60000)) where sandbox_id = ${box.sessionId}`);
const releaseLease = (box: Box) => db.execute(sql`update kortix.session_sandboxes set metadata = metadata - 'driveMountsLease' where sandbox_id = ${box.sessionId}`);

/** Every request of the box's `/drives/project` happened before the prompt reached the box. */
function expectBeforeForward(box: Box): void {
  const forward = platinum.requests.indexOf(FORWARD);
  expect(forward).toBeGreaterThan(-1);
  for (const request of projectRequests(box)) expect(platinum.requests.indexOf(request)).toBeLessThan(forward);
}

describe("the project's default branch moved: the next turn brings the box in line before the forward", () => {
  test('the box was only queued; the turn remounts /Project read-only, then forwards the prompt; the pending revocation is gone', async () => {
    const { w, launcher, box } = await turnWorld('turn-default-branch');
    await moveDefaultBranch(w, box);
    expect(mountOf(box)).toMatchObject({ read_only: false });
    expect((await prompt(w, box, launcher)).status).toBe(200);
    await expectReadOnly(box);
    expectBeforeForward(box);
    expect(await pendingOf(box)).toBeNull();
  });

  test("a pass that failed left the box pending and refused the turn; the next turn's grant does not change: the turn runs the pass before the forward", async () => {
    const { w, launcher, box } = await turnWorld('turn-failed-pass');
    const project = encodeURIComponent('/drives/project');
    platinum.onSandboxRequest = async (_method, path) => {
      if (path.includes(project)) throw new Error('storage refused the remount');
    };
    try {
      // /Project stays read-write above the reader's level: no turn runs.
      const refused = await prompt(w, box, launcher, 'reader');
      expect(refused.status).toBe(502);
      expect(await refused.json()).toMatchObject({ code: 'project_folder_leveling' });
      expect(platinum.requests).not.toContain(FORWARD);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'reader' });
    expect(mountOf(box)).toMatchObject({ read_only: false });
    expect(await pendingOf(box)).not.toBeNull();
    platinum.reset();
    // The same agent again: the grant is not written, so only the pending revocation brings the box in line.
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    await expectReadOnly(box);
    expectBeforeForward(box);
    expect(await pendingOf(box)).toBeNull();
  });

  test('a turn on a box with no pending revocation and no change of level: no provider call, the prompt is forwarded', async () => {
    const { w, launcher, box } = await turnWorld('turn-in-line');
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(platinum.requests).toEqual([FORWARD]);
  });
});

describe('a turn names another agent: the re-mint follows before the forward', () => {
  test('a box with no mount record (one from before the record) is not in line: the re-mint to reader remounts /Project read-only before the forward', async () => {
    const { w, launcher, box } = await turnWorld('turn-no-record');
    await db.execute(sql`update kortix.session_sandboxes set metadata = metadata - 'driveMounts' where sandbox_id = ${box.sessionId}`);
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    expect(mountOf(box)).toMatchObject({ read_only: true });
    expectBeforeForward(box);
  });

  test('reader lands nothing: /Project read-only before the forward; back to helper: read-write before the forward', async () => {
    const { w, launcher, box } = await turnWorld('turn-remint');
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'reader' });
    await expectReadOnly(box);
    expectBeforeForward(box);
    platinum.reset();
    expect((await prompt(w, box, launcher, 'helper')).status).toBe(200);
    await expectReadWrite(box);
    expectBeforeForward(box);
  });
});

describe("another pass holds the box's lease past the prompt's budget", () => {
  test('the turn after a default-branch move is refused at the deadline while /Project stays read-write; the drive worker remounts it once the lease is free, and the turn runs', async () => {
    const { w, launcher, box } = await turnWorld('turn-lease-pending');
    await moveDefaultBranch(w, box);
    const queued = await pendingOf(box);
    await holdLease(box);
    setPromptFollowBudgetForTests(5);
    const warnedBefore = budgetWarnings();
    const started = performance.now();
    const refused = await prompt(w, box, launcher);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ code: 'project_folder_leveling' });
    expect(performance.now() - started).toBeLessThan(2_000);
    // Two follows ran (the re-mint's, the pending pass) against one deadline: one warning.
    expect(budgetWarnings() - warnedBefore).toBe(1);
    expect(platinum.requests).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false });
    // Recorded again at the deadline: newer than the request the lease holder read, so its pass does not clear it.
    const pending = await pendingOf(box);
    expect(pending).not.toBeNull();
    expect(new Date(pending!).getTime()).toBeGreaterThanOrEqual(new Date(queued!).getTime());
    await releaseLease(box);
    platinum.reset();
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    await expectReadOnly(box);
    expect(await pendingOf(box)).toBeNull();
    // The retried turn finds /Project at its level.
    platinum.reset();
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(platinum.requests).toEqual([FORWARD]);
  });

  test('a provider call still in flight at the deadline refuses the turn, settles in the background, and permits retry', async () => {
    const { w, launcher, box } = await turnWorld('turn-slow-provider');
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const realSetTimeout = globalThis.setTimeout;
    const budgetMs = 60_000;
    const clock = spyOn(Date, 'now');
    let expire: () => void = () => { throw new Error('the prompt did not arm its deadline'); };
    // Leave preparation a full budget. Fire its timer only after its own
    // provider call is held, so slow DB/git setup cannot take the lease path.
    setPromptFollowBudgetForTests(budgetMs);
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(realSetTimeout, {
      apply(target, receiver, args) {
        const [handler, delay] = args;
        if (typeof handler === 'function' && typeof delay === 'number' && delay > 50_000 && delay <= budgetMs) {
          expire = () => handler();
        }
        return Reflect.apply(target, receiver, args);
      },
    }));
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'GET' && path === `/v1/sandboxes/${box.ext}`) {
        entered.resolve();
        await answer.promise;
      }
    };
    const lowering = prompt(w, box, launcher, 'reader');
    try {
      expect(await Promise.race([entered.promise.then(() => 'provider'), lowering.then(() => 'returned')])).toBe('provider');
      // The prompt started its budget during preparation. Advance from here
      // so a later follow in the same prompt sees that budget exhausted too.
      clock.mockReturnValue(Date.now() + budgetMs + 1);
      expire();
      const refused = await lowering;
      clock.mockRestore();
      expect(refused.status).toBe(502);
      expect(await refused.json()).toMatchObject({ code: 'project_folder_leveling' });
      expect(platinum.requests).not.toContain(FORWARD);
      expect(mountOf(box)).toMatchObject({ read_only: false });
      expect(await pendingOf(box)).not.toBeNull();
      // A new pass cannot finish while the provider remains held. Its lease
      // release proves the detached pass finished, not just its last attach.
    } finally {
      answer.resolve();
      clock.mockRestore();
      timer.mockRestore();
      platinum.onSandboxRequest = null;
      await lowering;
      const releaseDeadline = performance.now() + 5_000;
      while (performance.now() < releaseDeadline) {
        const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
        if (!row?.metadata?.driveMountsLease) break;
        await Bun.sleep(20);
      }
    }
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(row?.metadata?.driveMountsLease).toBeUndefined();
    expect(mountOf(box)).toMatchObject({ read_only: true });
    expect(await pendingOf(box)).not.toBeNull();
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    expect(await pendingOf(box)).toBeNull();
    platinum.reset();
    setPromptFollowBudgetForTests(null);
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
  });

  test("a re-mint's follow misses the deadline: the turn is refused, and the box is recorded for the drive worker; after its pass the turn runs", async () => {
    const { w, launcher, box } = await turnWorld('turn-lease-remint');
    expect(await pendingOf(box)).toBeNull();
    await holdLease(box);
    setPromptFollowBudgetForTests(5);
    const refused = await prompt(w, box, launcher, 'reader');
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ code: 'project_folder_leveling' });
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'reader' });
    expect(platinum.requests).toEqual([]);
    expect(await pendingOf(box)).not.toBeNull();
    await releaseLease(box);
    // The follow stopped waiting at the deadline: no pass of the prompt takes the free lease later (lease polls are at most 250 ms apart).
    await Bun.sleep(600);
    expect(platinum.requests).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false });
    platinum.reset();
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    await expectReadOnly(box);
    platinum.reset();
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    expect(platinum.requests).toEqual([FORWARD]);
  });

  test('a raise misses the deadline: the box holds /Project below the turn\'s level, so the turn goes on, and the box is recorded for the drive worker', async () => {
    const { w, launcher, box } = await turnWorld('turn-lease-raise');
    expect((await prompt(w, box, launcher, 'reader')).status).toBe(200);
    await expectReadOnly(box);
    platinum.reset();
    await holdLease(box);
    setPromptFollowBudgetForTests(5);
    expect((await prompt(w, box, launcher, 'helper')).status).toBe(200);
    expect(platinum.requests).toEqual([FORWARD]);
    expect(mountOf(box)).toMatchObject({ read_only: true });
    expect(await pendingOf(box)).not.toBeNull();
  });

  test('a follow while another pass holds the lease, with no pending revocation and the record in line: it waits for that pass, and the box is recorded at the deadline', async () => {
    const { w, box } = await turnWorld('turn-lease-in-line');
    await holdLease(box);
    setPromptFollowBudgetForTests(5);
    await followRepositoryAccess(box.sessionId, w.projectId);
    // That pass may be recording an older level: the record does not count as in line while it runs.
    expect(await pendingOf(box)).not.toBeNull();
    expect(platinum.requests).toEqual([]);
  });

  test("the prompt's deadline timer fires late (a busy event loop): the pass that found the lease held at the deadline still records the box", async () => {
    const { w, box } = await turnWorld('turn-late-timer');
    await holdLease(box);
    setPromptFollowBudgetForTests(5, { timer: false });
    await followRepositoryAccess(box.sessionId, w.projectId);
    expect(await pendingOf(box)).not.toBeNull();
  });
});

