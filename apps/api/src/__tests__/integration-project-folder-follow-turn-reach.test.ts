/**
 * Integration test (real Postgres, the real proxy turn path `forwardToSandbox`,
 * Platinum faked at `fetch`): a turn that a person other than the session's
 * creator starts marks the session (projects/lib/on-behalf-of.ts
 * `bindSessionTurnIdentity`, drives/session-reach.ts). The turn can leave code
 * and files in the box, so the box loses the creator's personal folder before
 * the prompt reaches it, and no later box of the session mounts it again.
 *
 * - Another member prompts the creator's private session: `/drives/me` leaves
 *   the box before the forward, the row carries the mark, and a resume plan
 *   names no personal folder.
 * - An account admin's turn: the same. The proxy gate is stubbed here; the
 *   real gate refuses a turn through oversight (integration-session-oversight-chat-only).
 * - Negative control: the creator's own turn sets no mark and the box keeps
 *   `/drives/me`.
 * - A session marked before, whose box still holds `/drives/me` and whose
 *   token already acts as the member: the member's turn drops it before the
 *   forward, though no token changes and no mark is set now.
 * - The folder does not leave the box (a synced box, a detach the provider
 *   refuses, another pass that holds the box's mount lease until the prompt's
 *   deadline): the turn is refused with 502 and never reaches the box. The
 *   box's mount pass is queued. The drive worker's pass removes a folder that
 *   stayed; the retried turn then runs. A synced box holds no person's folder
 *   (drives/service.ts `syncedBoxMayHold`); one that recorded the creator's
 *   folder before keeps it in its record, so every retry is refused until a
 *   new box, which records none. The creator's own turns on a synced box run
 *   and queue nothing. The deadline runs on a fake clock.
 * - A box that holds copies of files the creator picked (drives/own-files.ts)
 *   and no folder of the creator: copies cannot be taken out of a box, so
 *   another person's turn is refused like a folder that stays, and the box's
 *   pass is queued. The creator's own turn runs.
 * - The refusal names its cause: 502 `personal_folders_leaving`.
 * - A mount pass that planned `/drives/me` before the mark and attaches it
 *   while the turn arrives: the drop waits for that pass's lease, then
 *   detaches what the pass recorded, before the forward.
 * - The deadline bounds the whole drop: a held project reach lock and a slow
 *   detach each answer 502 at the deadline (fake clock). The detach that ends
 *   after it leaves a correct record and frees the lease.
 * - A refusal keeps the drive worker's backoff: a pending pass due later stays due later.
 * - A session the backfill marked, whose box still records the creator's
 *   folder: the creator's own turn drops it first, or answers 502 on a synced box.
 *
 * The box's transport (its ingress, its env push, its owner check) is stubbed;
 * the bind, the mark and the mount passes are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import * as realRequestContext from '../lib/request-context';
import * as realEnvSync from '../projects/lib/sandbox-env-sync';
import * as realTitle from '../projects/session-title-generate';
import * as realBackend from '../sandbox-proxy/backend';
import * as realOwnership from '../shared/preview-ownership';

/** The box the stubbed backend answers for (`loadSandbox`), set per turn. */
let record: realBackend.SandboxRecord | null = null;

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
// Imported after the stubs above: its graph evaluates the proxy's turn path.
const realSessionOpen = await import('../projects/session-open');
mock.module('../projects/session-open', () => ({ ...realSessionOpen, resumeStoppedSandboxByExternalId: async () => true }));

const { eq, sql } = await import('drizzle-orm');
const { accountTokens, driveMountRevocations, projectSessions, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const {
  DRIVE_MOUNTS_METADATA_KEY,
  dropPersonalFoldersOfReachedSession,
  reconcileSessionDrives,
  recordedDriveMounts,
  retryMountRevocations,
  sessionFilesScopeFor,
  sessionVolumeMounts,
  syncedBoxMayHold,
} = await import('../drives/service');
const { sessionReachLockKey } = await import('../drives/session-reach');
const { DRIVE_COPIES_METADATA_KEY, recordedDriveCopies } = await import('../drives/own-files');
const { markSessionReachedByTurn } = await import('../projects/lib/on-behalf-of');
const { forwardToSandbox } = await import('../sandbox-proxy/routes/preview');
const { __resetPromptDedupe } = await import('../sandbox-proxy/prompt-dedupe');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { installFollowSuite, person, runningBox, startSession } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-turn-reach');

/** The forward of a prompt, as the ordered log records it. */
const FORWARD = 'FORWARD prompt';
const ME = encodeURIComponent('/drives/me');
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
  await cleanupFixtures();
  mock.restore();
});
beforeEach(() => __resetPromptDedupe());

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

let seq = 0;
/** A turn of `prompter` through the proxy, as a person starts one (a JWT or a personal token: `bindTurnIdentity`). */
function prompt(w: World, box: Pick<Box, 'sessionId' | 'ext'>, prompter: Person, provider = 'platinum'): Promise<Response> {
  record = { sandboxId: box.sessionId, externalId: box.ext, sessionId: box.sessionId, agentName: 'helper', projectId: w.projectId, accountId: w.accountId, provider, status: 'active', baseUrl: '', serviceKey: 'svc-key' };
  seq += 1;
  return forwardToSandbox(
    box.ext,
    8000,
    { kind: 'principal', userId: prompter.userId, callerSessionId: null, boundCredentialSessionId: null, sandboxAuthored: false, bindTurnIdentity: true },
    'POST',
    '/session/ses_1/prompt_async',
    '',
    new Headers({ 'content-type': 'application/json', 'idempotency-key': `turn-${seq}-${crypto.randomUUID()}` }),
    new TextEncoder().encode(JSON.stringify({ parts: [{ type: 'text', text: `turn ${seq}` }] })).buffer as ArrayBuffer,
    'http://localhost:3000',
  );
}

/**
 * A turn that a session token starts through the proxy, as `routes/preview.ts`
 * classifies it: sandbox-authored, no identity bind. `credentialSessionId` is
 * the session the token is bound to; `userId` the person it acts as.
 */
function agentPrompt(w: World, box: Pick<Box, 'sessionId' | 'ext'>, input: { userId: string; credentialSessionId: string }, provider = 'platinum'): Promise<Response> {
  record = { sandboxId: box.sessionId, externalId: box.ext, sessionId: box.sessionId, agentName: 'helper', projectId: w.projectId, accountId: w.accountId, provider, status: 'active', baseUrl: '', serviceKey: 'svc-key' };
  seq += 1;
  return forwardToSandbox(
    box.ext,
    8000,
    { kind: 'principal', userId: input.userId, callerSessionId: input.credentialSessionId, boundCredentialSessionId: input.credentialSessionId, sandboxAuthored: true, bindTurnIdentity: false },
    'POST',
    '/session/ses_1/prompt_async',
    '',
    new Headers({ 'content-type': 'application/json', 'idempotency-key': `agent-turn-${seq}-${crypto.randomUUID()}` }),
    new TextEncoder().encode(JSON.stringify({ parts: [{ type: 'text', text: `agent turn ${seq}` }] })).buffer as ArrayBuffer,
    'http://localhost:3000',
  );
}

async function markOf(sessionId: string): Promise<Date | null> {
  const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.at ?? null;
}

async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

/** The creator's private session with a running box that holds `/drives/me`, and the creator's own first turn. */
async function creatorBox(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const box = await runningBox(w, launcher);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  expect((await prompt(w, box, launcher)).status).toBe(200);
  expect(await markOf(box.sessionId)).toBeNull();
  platinum.reset();
  return { w, launcher, box };
}

/** The turn marked the session, `/drives/me` left the box before the prompt reached it, and no resume plan names it. */
async function expectMarkedBeforeForward(w: World, launcher: Person, box: Box): Promise<void> {
  expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
  const forward = platinum.requests.indexOf(FORWARD);
  const drop = platinum.requests.findIndex((r) => r.startsWith('DELETE ') && r.endsWith(`/volumes/${ME}`));
  expect(forward).toBeGreaterThan(-1);
  expect(drop).toBeGreaterThan(-1);
  expect(drop).toBeLessThan(forward);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('session');
}

describe("a turn by a person other than the creator marks the session before the prompt reaches its box", () => {
  test("another member prompts the creator's private session: /drives/me leaves the box before the forward, and the creator's next box mounts none", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-member');
    const member = await person(w, 'member', { projectRole: 'member' });
    expect((await prompt(w, box, member)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
    // The creator's own turn after it: the mark stays, the folder does not come back.
    platinum.reset();
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  });

  test("an account admin's turn past the stubbed gate: the same", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-admin');
    const admin = await person(w, 'admin', { accountRole: 'admin' });
    expect((await prompt(w, box, admin)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test("negative control: the creator's own turns set no mark, and the box keeps /drives/me", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-own');
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeNull();
    expect(platinum.requests.filter((r) => r.endsWith(`/volumes/${ME}`))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(true);
  });
});

describe('a session marked before: the next turn of another person drops the folder the box still holds', () => {
  test("no token changes and no mark is set now: /drives/me leaves the box before the forward", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-marked');
    const member = await person(w, 'member', { projectRole: 'member' });
    // An earlier turn of the member left the token acting as them and marked the session; the folder stayed.
    await db.update(accountTokens).set({ userId: member.userId, onBehalfOfUserId: null }).where(eq(accountTokens.tokenId, box.tokenId));
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    expect((await prompt(w, box, member)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });
});

/** The box's pending mount pass: when it is due, or null when none is queued. */
async function queuedPass(sandboxId: string): Promise<Date | null> {
  const [row] = await db.select({ notBefore: driveMountRevocations.notBefore }).from(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, sandboxId));
  return row?.notBefore ?? null;
}

/** The turn was refused before its box: 502, and no forward. */
async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ code: 'personal_folders_leaving' });
  expect(platinum.requests).not.toContain(FORWARD);
}

/** The creator's private session with a running box off Platinum whose daemon syncs its recorded folders (drives/sync.ts `isDriveSyncBox`). */
async function syncedBox(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const { sessionId } = await startSession(w, launcher);
  const plan = (await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' }))!;
  const ext = `sbx-sync-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'daytona', externalId: ext, status: 'active',
    metadata: { [DRIVE_MOUNTS_METADATA_KEY]: plan.mounts, driveSync: true },
  });
  expect(await recordsPersonal(sessionId)).toBe(true);
  return { w, launcher, box: { sessionId, ext } };
}

async function recordsPersonal(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return recordedDriveMounts(row?.metadata).some((m) => m.role === 'me' || m.viaPerson);
}

describe("the creator's folder does not leave the box: another person's turn is refused, and runs once the folder is gone", () => {
  test("a synced box that recorded the creator's folder before: the creator's turns run and queue nothing; a member's turn answers 502, the folder stays in the record and the box's pass stays queued, and the retry answers 502 too; a new box records no personal folder, and the member's turn runs", async () => {
    const { w, launcher, box } = await syncedBox('turn-refused-synced');
    platinum.reset();
    expect((await prompt(w, box, launcher, 'daytona')).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
    expect(await queuedPass(box.sessionId)).toBeNull();
    expect(await recordsPersonal(box.sessionId)).toBe(true);
    const member = await person(w, 'member', { projectRole: 'member' });
    platinum.reset();
    await expectRefused(await prompt(w, box, member, 'daytona'));
    // The drop answered false (a synced box cannot confirm its copy left). The
    // pass that follows the member's token keeps the folder in the record and
    // fails (`SyncedBoxKeepsPersonalFolder`): the box stays fenced.
    expect(await recordsPersonal(box.sessionId)).toBe(true);
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    platinum.reset();
    await expectRefused(await prompt(w, box, member, 'daytona'));
    expect(platinum.requests).not.toContain(FORWARD);
    expect(await recordsPersonal(box.sessionId)).toBe(true);
    // A new box of the session: its boot records no person's folder (platform/services/session-sandbox.ts).
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    const booted = recordedDriveMounts(row?.metadata).filter(syncedBoxMayHold);
    await db.update(sessionSandboxes).set({ metadata: { [DRIVE_MOUNTS_METADATA_KEY]: booted, driveSync: true } }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    platinum.reset();
    expect((await prompt(w, box, member, 'daytona')).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
    expect(await recordsPersonal(box.sessionId)).toBe(false);
  });

  test("a detach the provider refuses: 502, the folder stays and the box's mount pass is queued; the drive worker's pass detaches it; the retried turn runs", async () => {
    const { w, box } = await creatorBox('turn-refused-detach');
    const member = await person(w, 'member', { projectRole: 'member' });
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(`/volumes/${ME}`)) throw new Error('storage refused the detach');
    };
    let refused: Response;
    try {
      refused = await prompt(w, box, member);
    } finally {
      platinum.onSandboxRequest = null;
    }
    await expectRefused(refused);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    // Queued: the follow's own pass failed on the same detach, so the drive worker retries it after its backoff.
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    // A second in the past: `now()` has microseconds, the worker's `new Date()` only milliseconds, so
    // `now()` itself can still be ahead of it inside the same millisecond.
    await db.execute(sql`update kortix.drive_mount_revocations set not_before = now() - interval '1 second' where sandbox_id = ${box.sessionId}::uuid`);
    await retryMountRevocations();
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    platinum.reset();
    expect((await prompt(w, box, member)).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
  });

  test("another pass holds the box's mount lease past the prompt's deadline (fake clock): 502 at the deadline, not after the lease", async () => {
    const { w, box } = await creatorBox('turn-refused-deadline');
    const member = await person(w, 'member', { projectRole: 'member' });
    // A holder that died: its lease runs out 60 s from now on the database's clock, which the fake clock does not move.
    await db.execute(sql`update kortix.session_sandboxes set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('driveMountsLease', jsonb_build_object('id', 'holder-that-died', 'untilMs', floor(extract(epoch from now()) * 1000) + 60000)) where sandbox_id = ${box.sessionId}`);
    const start = Date.now();
    setSystemTime(new Date(start));
    let waited = 0;
    // Every wait of the lease poll moves the fake clock instead of sleeping.
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
      const step = typeof ms === 'number' ? ms : ms.getTime() - Date.now();
      waited += step;
      setSystemTime(new Date(Date.now() + step));
    });
    let refused: Response;
    try {
      refused = await prompt(w, box, member);
    } finally {
      sleep.mockRestore();
      setSystemTime();
    }
    await expectRefused(refused);
    const due = await queuedPass(box.sessionId);
    expect(due).toBeInstanceOf(Date);
    expect(due!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    // It waited the prompt's budget (10 s), not the 60 s lease.
    expect(waited).toBeGreaterThanOrEqual(10_000);
    expect(waited).toBeLessThan(11_000);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  }, 15_000);
});

/**
 * A fake clock for a prompt's deadline. Each lease poll moves it at once; the
 * prompt's deadline wait (1 s or more) moves it only once `open()` is called,
 * so a test chooses the moment the deadline arrives. Never a real sleep.
 */
function deadlineClock() {
  const start = Date.now();
  setSystemTime(new Date(start));
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let waited = 0;
  const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
    const step = typeof ms === 'number' ? ms : ms.getTime() - Date.now();
    if (step >= 1_000) await opened;
    waited += step;
    setSystemTime(new Date(Date.now() + step));
  });
  return {
    open,
    waited: () => waited,
    restore: () => {
      sleep.mockRestore();
      setSystemTime();
    },
  };
}

/** The box row's mount lease and whether its record holds a personal folder. */
async function boxState(sessionId: string): Promise<{ leased: boolean; personal: boolean }> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  const metadata = (row?.metadata ?? {}) as Record<string, unknown>;
  return { leased: metadata.driveMountsLease !== undefined, personal: recordedDriveMounts(metadata).some((m) => m.role === 'me' || m.viaPerson) };
}

/** Reads the box until its lease is free (database round trips, no sleep). */
async function leaseFreed(sessionId: string): Promise<{ leased: boolean; personal: boolean }> {
  let state = await boxState(sessionId);
  for (let i = 0; i < 2_000 && state.leased; i++) state = await boxState(sessionId);
  return state;
}

describe("a box that holds copies of the creator's picked files and no folder of the creator", () => {
  test("the creator's own turn runs; another member's turn is refused with 502 like a folder that stays, the drop queues the box's pass, the copies stay recorded, and every later turn is refused until a new box", async () => {
    const { w, launcher, box } = await creatorBox('turn-refused-copies');
    // The box as a narrowed session's boot can leave it: the creator's picked file as a copy, no folder of the creator.
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    const mounts = recordedDriveMounts(row?.metadata);
    const own = mounts.find((m) => m.role === 'me')!;
    const copies = { driveId: own.driveId, mountPath: '/drives/me', subdir: own.subdir, files: ['a.md'], readOnly: false };
    await db
      .update(sessionSandboxes)
      .set({ metadata: { ...(row?.metadata as Record<string, unknown>), [DRIVE_MOUNTS_METADATA_KEY]: mounts.filter((m) => m.role !== 'me' && !m.viaPerson), [DRIVE_COPIES_METADATA_KEY]: copies } })
      .where(eq(sessionSandboxes.sandboxId, box.sessionId));
    platinum.sandboxes.get(box.ext)?.delete('/drives/me');
    expect(await recordsPersonal(box.sessionId)).toBe(false);
    platinum.reset();
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
    expect(await queuedPass(box.sessionId)).toBeNull();
    const member = await person(w, 'member', { projectRole: 'member' });
    platinum.reset();
    await expectRefused(await prompt(w, box, member));
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    const [after] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(recordedDriveCopies(after?.metadata)?.files).toEqual(['a.md']);
    // The drop itself queues the box's pass (the turn's own follow then ran it: nothing it can take out).
    await db.delete(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, box.sessionId));
    expect(await dropPersonalFoldersOfReachedSession(box.sessionId)).toBe(false);
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    // Copies never leave a box: like a synced box that keeps a folder, every turn of the marked session is refused until a new box.
    platinum.reset();
    await expectRefused(await prompt(w, box, member));
    platinum.reset();
    await expectRefused(await prompt(w, box, launcher));
  });
});

describe('the drop decides under the box mount lease', () => {
  // A queued turn no person starts (a trigger fire) marks and drops through
  // `markSessionReachedByTurn`: no follow of a token change runs after it, so
  // the drop alone must see a pass that is attaching the folder.
  test("a mount pass that planned /drives/me before the mark attaches it while a trigger's turn arrives: the drop waits for the pass, then the folder leaves the box", async () => {
    const { box } = await creatorBox('turn-reach-inflight-pass');
    // The box holds no personal folder now: a pass is about to attach it.
    platinum.sandboxes.get(box.ext)!.delete('/drives/me');
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    const kept = recordedDriveMounts(row!.metadata).filter((m) => !(m.role === 'me' || m.viaPerson));
    await db.update(sessionSandboxes).set({ metadata: { ...(row!.metadata as object), [DRIVE_MOUNTS_METADATA_KEY]: kept } }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    platinum.reset();

    let attachSeen!: () => void;
    const attaching = new Promise<void>((resolve) => (attachSeen = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'POST' && path.endsWith(`/volumes/${ME}`)) {
        attachSeen();
        await released;
      }
    };
    // The pass reads the session while it is still the creator's own, and attaches /drives/me.
    const pass = reconcileSessionDrives(box.sessionId);
    await attaching;
    // The drop's first wait (for the pass's lease) lets the attach finish.
    const realSleep = Bun.sleep;
    let waitedForLease!: () => void;
    const leaseWait = new Promise<'lease-wait'>((resolve) => (waitedForLease = () => resolve('lease-wait')));
    const sleep = spyOn(Bun, 'sleep').mockImplementation((ms: number | Date) => {
      waitedForLease();
      return realSleep(ms);
    });
    try {
      const turn = markSessionReachedByTurn({ sessionId: box.sessionId, author: null });
      const first = await Promise.race([turn.then(() => 'turn' as const), leaseWait]);
      release();
      expect(first).toBe('lease-wait');
      expect(await turn).toBe(true);
      await pass;
    } finally {
      release();
      sleep.mockRestore();
      platinum.onSandboxRequest = null;
    }
    const attach = platinum.requests.findIndex((r) => r.startsWith('POST ') && r.endsWith(`/volumes/${ME}`));
    const drop = platinum.requests.findIndex((r) => r.startsWith('DELETE ') && r.endsWith(`/volumes/${ME}`));
    expect(attach).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(attach);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordsPersonal(box.sessionId)).toBe(false);
  }, 15_000);
});

describe("the prompt's deadline bounds the whole drop (fake clock)", () => {
  test("the project's reach lock is held past the deadline: 502 at the deadline while it is still held; the drop that ends after it detaches and frees the lease", async () => {
    const { w, box } = await creatorBox('turn-deadline-reach-lock');
    const member = await person(w, 'member', { projectRole: 'member' });
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => (unlock = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // A write that lets more people reach the project holds its reach lock.
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${sessionReachLockKey(sql`${w.projectId}::uuid::text`)})`);
      locked();
      await unlocked;
    });
    await isLocked;
    const clock = deadlineClock();
    let res: Response;
    try {
      const turn = prompt(w, box, member);
      // The drop waits on the reach lock, under the box's lease.
      let waiting = false;
      for (let i = 0; i < 5_000 && !waiting; i++) {
        const [row] = (await db.execute(sql`select exists (select 1 from pg_locks where locktype = 'advisory' and not granted) as waiting`)) as unknown as Array<{ waiting: boolean }>;
        waiting = row!.waiting;
      }
      expect(waiting).toBe(true);
      clock.open();
      res = await turn;
    } finally {
      clock.restore();
    }
    await expectRefused(res);
    expect(clock.waited()).toBeGreaterThanOrEqual(10_000);
    expect(clock.waited()).toBeLessThan(11_000);
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    // Answered while the lock was still held.
    unlock();
    await holder;
    expect(await leaseFreed(box.sessionId)).toEqual({ leased: false, personal: false });
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  }, 15_000);

  test('the detach runs past the deadline: 502 at the deadline; the detach that ends after it leaves a correct record and frees the lease', async () => {
    const { w, box } = await creatorBox('turn-deadline-slow-detach');
    const member = await person(w, 'member', { projectRole: 'member' });
    let detachSeen!: () => void;
    const detaching = new Promise<void>((resolve) => (detachSeen = resolve));
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(`/volumes/${ME}`)) {
        detachSeen();
        await finished;
      }
    };
    const clock = deadlineClock();
    let res: Response;
    try {
      const turn = prompt(w, box, member);
      await detaching;
      clock.open();
      res = await turn;
    } finally {
      clock.restore();
    }
    await expectRefused(res);
    expect(clock.waited()).toBeGreaterThanOrEqual(10_000);
    expect(clock.waited()).toBeLessThan(11_000);
    // The detach is still running: the box still holds the folder, under the drop's lease.
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    finish();
    try {
      expect(await leaseFreed(box.sessionId)).toEqual({ leased: false, personal: false });
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  }, 15_000);
});

describe("a refusal keeps the drive worker's backoff", () => {
  test('a box whose pending pass is due in an hour: a refused drop leaves it due in an hour', async () => {
    const { box } = await creatorBox('turn-refused-backoff');
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    const later = new Date(Date.now() + 60 * 60 * 1000);
    await db.insert(driveMountRevocations).values({ sandboxId: box.sessionId, lastError: 'an earlier failed pass', notBefore: later, attempts: 3 });
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(`/volumes/${ME}`)) throw new Error('storage refused the detach');
    };
    try {
      expect(await dropPersonalFoldersOfReachedSession(box.sessionId)).toBe(false);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect((await queuedPass(box.sessionId))?.getTime()).toBe(later.getTime());
  });

  test('a box with no pending pass: the refusal queues one due now', async () => {
    const { box } = await creatorBox('turn-refused-due-now');
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(`/volumes/${ME}`)) throw new Error('storage refused the detach');
    };
    try {
      expect(await dropPersonalFoldersOfReachedSession(box.sessionId)).toBe(false);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect((await queuedPass(box.sessionId))!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });
});

describe("the creator's turn on a session the backfill marked", () => {
  test("the box still records the creator's folder: the creator's own turn takes it out before the forward", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-backfilled');
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    expect((await prompt(w, box, launcher)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test("a synced box: the creator's own turn answers 502 personal_folders_leaving", async () => {
    const { w, launcher, box } = await syncedBox('turn-reach-backfilled-synced');
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    platinum.reset();
    await expectRefused(await prompt(w, box, launcher, 'daytona'));
  });

  // The negative control: an unmarked session's creator turn runs no drop. A
  // drop would wait for the project's reach lock under the box's lease.
  test("an unmarked session: the creator's own turn runs while the project's reach lock is held, and queues nothing", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-unmarked-own');
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => (unlock = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${sessionReachLockKey(sql`${w.projectId}::uuid::text`)})`);
      locked();
      await unlocked;
    });
    await isLocked;
    try {
      expect((await prompt(w, box, launcher)).status).toBe(200);
    } finally {
      unlock();
      await holder;
    }
    expect(await markOf(box.sessionId)).toBeNull();
    expect(await queuedPass(box.sessionId)).toBeNull();
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  }, 5_000);
});

describe('a turn a session token starts through the proxy passes the same reach mark and drop', () => {
  /** A session of the creator that another person reached (a share), whose token now acts as that person. */
  async function reachedParent(w: World, creator: Person, other: Person): Promise<string> {
    const { sessionId } = await startSession(w, creator);
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, sessionId));
    await db.update(accountTokens).set({ userId: other.userId, onBehalfOfUserId: other.userId }).where(eq(accountTokens.sessionId, sessionId));
    return sessionId;
  }

  test("a reached parent session's token starts a turn on the box of a session it spawned: the child is marked and /drives/me leaves before the forward", async () => {
    const { w, launcher, box } = await creatorBox('agent-turn-parent');
    const member = await person(w, 'member', { projectRole: 'member' });
    const parent = await reachedParent(w, launcher, member);
    await db.update(projectSessions).set({ parentSessionId: parent, metadata: { spawned_by_session: parent } }).where(eq(projectSessions.sessionId, box.sessionId));
    expect((await agentPrompt(w, box, { userId: member.userId, credentialSessionId: parent })).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test('the same turn into a synced box: 502 personal_folders_leaving, and the box never receives it', async () => {
    const { w, launcher, box } = await syncedBox('agent-turn-parent-synced');
    const member = await person(w, 'member', { projectRole: 'member' });
    const parent = await reachedParent(w, launcher, member);
    platinum.reset();
    await expectRefused(await agentPrompt(w, box, { userId: member.userId, credentialSessionId: parent }, 'daytona'));
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
  });

  test("a session the backfill marked: its own token's turn drops the creator's folder first", async () => {
    const { w, launcher, box } = await creatorBox('agent-turn-own-marked');
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    expect((await agentPrompt(w, box, { userId: launcher.userId, credentialSessionId: box.sessionId })).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test("negative control: an unmarked session's own token, acting as its creator: no mark, the box keeps /drives/me", async () => {
    const { w, launcher, box } = await creatorBox('agent-turn-own');
    expect((await agentPrompt(w, box, { userId: launcher.userId, credentialSessionId: box.sessionId })).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
    expect(await markOf(box.sessionId)).toBeNull();
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  });
});

describe('a mount pass whose lease lapsed counts as a pass until it is released or reaped', () => {
  /**
   * The box under a pass that planned /drives/me and has not attached it yet:
   * the record and the box hold no personal folder, and the pass's lease ran
   * out 1 s ago on the database's clock (its renewal failed).
   */
  async function lapsedPass(box: Box) {
    const mount = platinum.sandboxes.get(box.ext)!.get('/drives/me')!;
    platinum.sandboxes.get(box.ext)!.delete('/drives/me');
    const [r] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    const metadata = (r?.metadata ?? {}) as Record<string, unknown>;
    const kept = recordedDriveMounts(metadata).filter((m) => !(m.role === 'me' || m.viaPerson));
    await db.update(sessionSandboxes).set({ metadata: { ...metadata, [DRIVE_MOUNTS_METADATA_KEY]: kept } }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    await db.execute(sql`update kortix.session_sandboxes set metadata = metadata || jsonb_build_object('driveMountsLease', jsonb_build_object('id', 'pass-with-lapsed-lease', 'untilMs', floor(extract(epoch from now()) * 1000) - 1000)) where sandbox_id = ${box.sessionId}`);
    expect(await boxState(box.sessionId)).toEqual({ leased: true, personal: false });
    return mount;
  }

  /** The lapsed pass ends: it attaches /drives/me, records it and releases its own lease. */
  async function lapsedPassEnds(box: Box, recorded: unknown, mount: Awaited<ReturnType<typeof lapsedPass>>): Promise<void> {
    platinum.sandboxes.get(box.ext)!.set('/drives/me', mount);
    await db.update(sessionSandboxes).set({ metadata: sql`(metadata - 'driveMountsLease') || jsonb_build_object(${DRIVE_MOUNTS_METADATA_KEY}::text, ${JSON.stringify(recorded)}::jsonb)` }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  }

  async function recordedMounts(box: Box): Promise<unknown> {
    const [r] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    return recordedDriveMounts(r?.metadata);
  }

  // A queued turn of another person (`markSessionReachedByTurn`, as
  // `continueSession` runs it): no follow of a token change runs after the
  // drop, so the only wait is the drop's own.
  const queuedTurn = (box: Box, author: Person) => markSessionReachedByTurn({ sessionId: box.sessionId, author: author.userId });

  test("another person's queued turn (fake clock): refused at the deadline, the box's pass is queued; when the pass ends and releases its lease, the retried turn detaches what it attached", async () => {
    const { w, box } = await creatorBox('turn-lapsed-lease');
    const withPersonal = await recordedMounts(box);
    const member = await person(w, 'member', { projectRole: 'member' });
    const mount = await lapsedPass(box);
    const clock = deadlineClock();
    let refused: unknown;
    let waited: number;
    try {
      refused = await queuedTurn(box, member).then(() => null, (err: unknown) => err);
      waited = clock.waited();
    } finally {
      clock.open();
      clock.restore();
    }
    expect((refused as Error | null)?.name).toBe('PersonalFoldersStayed');
    expect(waited!).toBeGreaterThanOrEqual(10_000);
    expect(waited!).toBeLessThan(11_000);
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    await lapsedPassEnds(box, withPersonal, mount);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    platinum.reset();
    await queuedTurn(box, member);
    expect(platinum.requests.some((r) => r.startsWith('DELETE ') && r.endsWith(`/volumes/${ME}`))).toBe(true);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await boxState(box.sessionId)).toEqual({ leased: false, personal: false });
  });

  test("a holder that died: the box's next pass reaps the lapsed lease, and the retried turn runs", async () => {
    const { w, box } = await creatorBox('turn-lapsed-lease-reaped');
    const member = await person(w, 'member', { projectRole: 'member' });
    await lapsedPass(box);
    const clock = deadlineClock();
    let refused: unknown;
    try {
      refused = await queuedTurn(box, member).then(() => null, (err: unknown) => err);
    } finally {
      clock.open();
      clock.restore();
    }
    expect((refused as Error | null)?.name).toBe('PersonalFoldersStayed');
    // The box's next pass (the drive worker's, here run for this box alone) takes the lapsed lease over and releases it.
    await reconcileSessionDrives(box.sessionId);
    expect(await boxState(box.sessionId)).toEqual({ leased: false, personal: false });
    await queuedTurn(box, member);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  });
});
