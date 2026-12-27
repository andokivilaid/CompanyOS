/**
 * Integration test (real local PostgreSQL): a composer's first prompt held for
 * its box's boot claim (`boot-claim.ts`) is delivered exactly once.
 *
 * The row is the lock. The box's claim, the drain's claim and the release each
 * take a `queued` row whose hold is live and remove the hold in the same
 * statement, so exactly one of them takes it. These tests drive the real
 * statements against the real tables: the row builder (`pending-prompt.ts`),
 * the drain's claim (`claimDueLifecycleCommands`), acceptance
 * (`acceptSandboxTurn`) and the reaper's requeue (`requeueAbandonedPrompt`).
 * Only the proxy's turn-start layers and the drain run are stubbed: the first
 * reads memory services, the second would post to a box.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { projectSessions, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { removeSeeded, seedProject, seedSession, type SeededProject } from '../../__tests__/helpers/integration-fixtures';
import * as realTurnStart from '../../sandbox-proxy/forward/turn-start';
import * as realDrain from './drain';

let layersGate: Promise<void> | null = null;
/** Whose personal memory the last boot turn may read. */
let memoryPrompter: string | null | undefined;
mock.module('../../sandbox-proxy/forward/turn-start', () => ({
  ...realTurnStart,
  withTurnStartLayers: async (req: realTurnStart.TurnLayerRequest, body: ArrayBuffer) => {
    memoryPrompter = req.memoryPrompter;
    if (layersGate) await layersGate;
    const parsed = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    return new TextEncoder().encode(JSON.stringify({ ...parsed, system: '## Where you are\n- test' })).buffer;
  },
}));
const drained: Array<{ idempotencyKey?: string }> = [];
mock.module('./drain', () => ({
  ...realDrain,
  drainSessionLifecycleQueue: async (input: { idempotencyKey?: string }) => {
    drained.push(input);
  },
}));

const { claimBootPrompt, recoverUnadmittedBootClaim, releaseBootHold } = await import('./boot-claim');
const { BOOT_CLAIM_WINDOW_MS, convertPendingPromptToInboxRow } = await import('./pending-prompt');
const { claimDueLifecycleCommands } = await import('./command-claims');
const { requeueAbandonedPrompt } = await import('./redelivery');
const { abandonSandboxTurn, acceptSandboxTurn, adoptRuntimeSandboxTurn } = await import('../sandbox-turn-lifecycle');

const seeded: SeededProject[] = [];
let project: SeededProject;
const userId = crypto.randomUUID();

afterAll(async () => {
  for (const { project_id } of seeded) {
    await db.execute(sql`DELETE FROM kortix.session_turns WHERE project_id = ${project_id}::uuid`).catch(() => undefined);
    await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, project_id)).catch(() => undefined);
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, project_id)).catch(() => undefined);
  }
  await removeSeeded(seeded).catch(() => undefined);
});

/** A new session with a running box and its first prompt held as session-create writes it. */
async function heldSession(options: { holdEndsInMs?: number; dueNow?: boolean } = {}) {
  if (!project) {
    project = await seedProject('boot-claim');
    seeded.push(project);
  }
  const sessionId = await seedSession(project, userId);
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId,
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    provider: 'platinum',
    externalId: `sbx_${sessionId.slice(0, 8)}`,
    status: 'active',
    config: {},
    metadata: {},
  });
  const { rowValues } = convertPendingPromptToInboxRow({
    pendingPrompt: { text: 'Run uname -r', agent: null, model: null, variant: null, attachment_names: [] },
    projectId: project.project_id,
    accountId: project.account_id,
    sessionId,
    actorUserId: userId,
    bootClaimUntil: new Date(Date.now() + (options.holdEndsInMs ?? BOOT_CLAIM_WINDOW_MS)),
  });
  const [row] = await db.insert(sessionLifecycleCommands).values(rowValues!).returning();
  // "Send now" makes a held row due before its hold ends.
  if (options.dueNow) {
    await db.update(sessionLifecycleCommands).set({ availableAt: new Date(Date.now() - 1_000) })
      .where(eq(sessionLifecycleCommands.commandId, row.commandId));
  }
  return { sessionId, row };
}

const boxClaim = (sessionId: string) =>
  claimBootPrompt({ sessionId, sandboxId: sessionId, projectId: project.project_id, agentName: 'default' });
const drainClaim = (idempotencyKey: string) =>
  claimDueLifecycleCommands({ workerId: `test-${crypto.randomUUID()}`, limit: 5, idempotencyKey });

async function readRow(commandId: string) {
  const [row] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, commandId));
  return row;
}
async function ledgerTurns(sessionId: string) {
  const result = await db.execute(sql`SELECT turn_token, message_id, state FROM kortix.session_turns WHERE session_id = ${sessionId} ORDER BY started_at`);
  return ((result as { rows?: unknown[] }).rows ?? result) as Array<Record<string, unknown>>;
}
async function boxTurns(sessionId: string): Promise<Record<string, { state: string; messageId: string; source?: string }>> {
  const [box] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes)
    .where(eq(sessionSandboxes.sandboxId, sessionId));
  return ((box?.metadata as { activeTurns?: Record<string, never> } | null)?.activeTurns ?? {});
}

describe('a composer first prompt held for the boot claim', () => {
  test('the row is due when its hold ends, and no drain takes it before', async () => {
    const { row } = await heldSession();
    const payload = row.payload as { bootClaimUntil?: string; wireMessageId?: string };
    expect(payload.bootClaimUntil).toBe(row.availableAt.toISOString());
    expect(row.availableAt.getTime()).toBeGreaterThan(Date.now() + BOOT_CLAIM_WINDOW_MS - 5_000);
    expect(await drainClaim(row.idempotencyKey!)).toEqual([]);
  });

  test('normal path: the box takes it, acceptance closes it delivered', async () => {
    const { sessionId, row } = await heldSession();
    const wireId = (row.payload as { wireMessageId: string }).wireMessageId;

    const claim = await boxClaim(sessionId);
    expect(claim).toMatchObject({ prompt: 'Run uname -r', messageId: wireId });
    expect(memoryPrompter).toBe(userId);
    expect(claim!.body).toMatchObject({
      message_id: wireId,
      parts: [{ type: 'text', text: 'Run uname -r' }],
      system: '## Where you are\n- test',
    });

    const taken = await readRow(row.commandId);
    expect(taken.status).toBe('succeeded');
    expect(taken.result).toMatchObject({ status: 'forwarded', forwarded_message_id: wireId, boot_turn_token: claim!.turnToken });
    expect((taken.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    expect((await boxTurns(sessionId))[claim!.turnToken]).toMatchObject({ state: 'delivering', messageId: wireId, source: 'ui' });

    // The ledger knows the message before acceptance, as for a prompt the proxy
    // posted: a `turn_begin` relay that lands first adopts no second turn.
    expect(await ledgerTurns(sessionId)).toEqual([{ turn_token: claim!.turnToken, message_id: wireId, state: 'delivering' }]);
    expect(await adoptRuntimeSandboxTurn(sessionId, { runtimeSessionId: 'root', messageId: wireId })).toBe('known_message');

    // A lost answer or a daemon restart before acceptance: the same turn again.
    expect(await boxClaim(sessionId)).toMatchObject({ turnToken: claim!.turnToken, messageId: wireId });
    // No drain can take it any more.
    expect(await drainClaim(row.idempotencyKey!)).toEqual([]);

    expect(await acceptSandboxTurn({ sandboxId: sessionId }, claim!.turnToken, { runtimeSessionId: 'root', messageId: wireId })).toBe(true);
    expect((await readRow(row.commandId)).result).toMatchObject({ status: 'delivered', forwarded_message_id: wireId });
    expect(await ledgerTurns(sessionId)).toEqual([{ turn_token: claim!.turnToken, message_id: wireId, state: 'active' }]);
    // Accepted: a later claim (a new daemon process) gets nothing.
    expect(await boxClaim(sessionId)).toBeNull();
  });

  test('the drain claimed first: the box claim gets nothing, ever', async () => {
    const { sessionId, row } = await heldSession({ dueNow: true });
    const [claimed] = await drainClaim(row.idempotencyKey!);
    expect(claimed?.status).toBe('running');
    expect((claimed!.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    expect(await boxClaim(sessionId)).toBeNull();
    // The drain hands it back (a shutdown, an admission refusal): the hold is gone for good.
    await db.update(sessionLifecycleCommands).set({ status: 'queued', lockedBy: null, lockedUntil: null })
      .where(eq(sessionLifecycleCommands.commandId, row.commandId));
    expect(await boxClaim(sessionId)).toBeNull();
    expect(await boxTurns(sessionId)).toEqual({});
  });

  test('the drain claims while the box is mid-claim: the box claim loses', async () => {
    const { sessionId, row } = await heldSession({ dueNow: true });
    let open!: () => void;
    layersGate = new Promise((resolve) => (open = resolve));
    try {
      // The box read the held row and is building its body; the drain takes the row meanwhile.
      const box = boxClaim(sessionId);
      await Bun.sleep(50);
      expect((await drainClaim(row.idempotencyKey!)).length).toBe(1);
      open();
      expect(await box).toBeNull();
    } finally {
      layersGate = null;
    }
    expect(await boxTurns(sessionId)).toEqual({});
  });

  test('race: a concurrent box claim and drain claim deliver it exactly once', async () => {
    const wins = { box: 0, drain: 0 };
    for (let i = 0; i < 30; i += 1) {
      const { sessionId, row } = await heldSession({ dueNow: true });
      // Alternate who starts first; both statements are in flight together.
      const lead = i % 3;
      const [box, drain] = await Promise.all([
        Bun.sleep(lead === 1 ? 5 : 0).then(() => boxClaim(sessionId)),
        Bun.sleep(lead === 2 ? 5 : 0).then(() => drainClaim(row.idempotencyKey!)),
      ]);
      const boxWon = box !== null;
      const drainWon = drain.length === 1;
      expect(Number(boxWon) + Number(drainWon)).toBe(1);
      const final = await readRow(row.commandId);
      const turns = await boxTurns(sessionId);
      if (boxWon) {
        wins.box += 1;
        expect(final.status).toBe('succeeded');
        expect(Object.keys(turns)).toEqual([box!.turnToken]);
      } else {
        wins.drain += 1;
        expect(final.status).toBe('running');
        expect(turns).toEqual({});
      }
      expect((final.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    }
    expect(wins.box + wins.drain).toBe(30);
  });

  test('crash before acceptance: the reaper requeues it for the drain, and no box takes it again', async () => {
    const { sessionId, row } = await heldSession();
    const claim = await boxClaim(sessionId);
    expect(claim).not.toBeNull();
    // The box died before `turn_accepted`. The reaper ends the delivering
    // record (never ran) and gives the prompt back (box-reaper.ts).
    expect(await abandonSandboxTurn({ sandboxId: sessionId }, claim!.turnToken)).toBe(true);
    expect(await requeueAbandonedPrompt({
      sessionId,
      wireMessageId: claim!.messageId,
      turnToken: claim!.turnToken,
      endReason: 'runtime_gone',
    })).toBe('requeued');
    const requeued = await readRow(row.commandId);
    expect(requeued.status).toBe('queued');
    expect((requeued.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    // A replacement box boots: the hold is gone, so its claim gets nothing,
    // and the drain delivers the prompt.
    expect(await boxClaim(sessionId)).toBeNull();
    expect((await drainClaim(row.idempotencyKey!)).length).toBe(1);
  });

  test('a daemon without prompt_body, or a box ready without its prompt: the release sends it now', async () => {
    const { sessionId, row } = await heldSession();
    drained.length = 0;
    await releaseBootHold(sessionId);
    const released = await readRow(row.commandId);
    expect((released.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    expect(released.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    await Bun.sleep(20);
    expect(drained).toEqual([{ idempotencyKey: row.idempotencyKey! }]);
    expect(await boxClaim(sessionId)).toBeNull();
    expect((await drainClaim(row.idempotencyKey!)).length).toBe(1);
  });

  test('the body carries what the drain would: the project default effort, the session agent', async () => {
    const effortProject = await seedProject('boot-claim-effort', { metadata: { default_reasoning_effort: 'max' } });
    seeded.push(effortProject);
    const saved = project;
    project = effortProject;
    try {
      const { sessionId } = await heldSession();
      // `deepseek/deepseek-v4-flash` (bundled catalog) publishes `max`, as in the drain's own test.
      await db.update(projectSessions).set({ metadata: { model: 'deepseek/deepseek-v4-flash' }, agentName: 'researcher' })
        .where(eq(projectSessions.sessionId, sessionId));
      const claim = await claimBootPrompt({ sessionId, sandboxId: sessionId, projectId: project.project_id, agentName: 'researcher' });
      expect(claim!.body).toMatchObject({ agent: 'researcher', variant: 'max' });
      // The legacy `default` sentinel is dropped, as the proxy drops it.
      const other = await heldSession();
      expect((await boxClaim(other.sessionId))!.body.agent).toBeUndefined();
    } finally {
      project = saved;
    }
  });

  test('a claim slower than its answer budget takes nothing; the drain sends the prompt now', async () => {
    const { sessionId, row } = await heldSession();
    drained.length = 0;
    let open!: () => void;
    layersGate = new Promise((resolve) => (open = resolve));
    try {
      const slow = claimBootPrompt({ sessionId, sandboxId: sessionId, projectId: project.project_id, agentName: 'default', answerBudgetMs: 30 });
      await Bun.sleep(60);
      open();
      expect(await slow).toBeNull();
    } finally {
      layersGate = null;
    }
    const released = await readRow(row.commandId);
    expect(released.status).toBe('queued');
    expect((released.payload as Record<string, unknown>).bootClaimUntil).toBeUndefined();
    expect(released.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await boxTurns(sessionId)).toEqual({});
    await Bun.sleep(20);
    expect(drained).toEqual([{ idempotencyKey: row.idempotencyKey! }]);
  });

  test('a box that booted without its claimed prompt gets it back through the drain', async () => {
    const { sessionId, row } = await heldSession();
    // The claim took the row, but its answer reached a daemon that had stopped reading.
    const claim = await boxClaim(sessionId);
    expect(claim).not.toBeNull();
    drained.length = 0;
    expect(await recoverUnadmittedBootClaim(sessionId, sessionId)).toBe('requeued');
    const requeued = await readRow(row.commandId);
    expect(requeued.status).toBe('queued');
    expect(requeued.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(requeued.result).toMatchObject({ redelivered_from: claim!.turnToken });
    expect(await boxTurns(sessionId)).toEqual({});
    expect(await ledgerTurns(sessionId)).toEqual([{ turn_token: claim!.turnToken, message_id: claim!.messageId, state: 'ended' }]);
    await Bun.sleep(20);
    expect(drained).toEqual([{ idempotencyKey: row.idempotencyKey! }]);
    // Exactly once: no box takes it again, the drain does, and a second recovery finds nothing.
    expect(await boxClaim(sessionId)).toBeNull();
    expect(await recoverUnadmittedBootClaim(sessionId, sessionId)).toBe('none');
    expect((await drainClaim(row.idempotencyKey!)).length).toBe(1);
  });

  test('a recovery never undoes a turn the runtime accepted', async () => {
    const { sessionId, row } = await heldSession();
    const claim = await boxClaim(sessionId);
    expect(await acceptSandboxTurn({ sandboxId: sessionId }, claim!.turnToken, { runtimeSessionId: 'root', messageId: claim!.messageId })).toBe(true);
    expect(await recoverUnadmittedBootClaim(sessionId, sessionId)).toBe('none');
    expect((await readRow(row.commandId)).result).toMatchObject({ status: 'delivered' });
    expect(Object.values(await boxTurns(sessionId)).map((turn) => turn.state)).toEqual(['active']);
  });

  test('an expired hold is not claimed by the box', async () => {
    const { sessionId, row } = await heldSession({ holdEndsInMs: -1_000 });
    expect(await boxClaim(sessionId)).toBeNull();
    expect((await drainClaim(row.idempotencyKey!)).length).toBe(1);
  });
});

describe('a CLI, trigger or eval first prompt (initial_prompt)', () => {
  test('the claim records the turn in the ledger first, so a turn_begin adopts no second turn', async () => {
    const { claimInitialTurn } = await import('../routes/turn-stream-handlers');
    if (!project) {
      project = await seedProject('boot-claim');
      seeded.push(project);
    }
    const sessionId = await seedSession(project, userId);
    const token = crypto.randomUUID();
    const messageId = 'msg_0193a1b2c3d4AbCdEfGhIjKlMn';
    const metadata = { activeTurns: { [token]: { token, state: 'delivering', runtimeSessionId: null, messageId, startedAtMs: Date.now() } } };
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, accountId: project.account_id, projectId: project.project_id,
      provider: 'platinum', externalId: `sbx_${sessionId.slice(0, 8)}`, status: 'active', config: {}, metadata,
    });
    const responder = { json: (body: unknown, status = 200) => Response.json(body, { status }) };
    const boot = { sessionId, projectId: project.project_id, accountId: project.account_id, agentName: 'default', promptBody: true };
    const claim = async () => (await (await claimInitialTurn(responder, sessionId, metadata, { initial_prompt: 'run the eval' }, null, boot)).json()) as {
      initial_turn: { turn_token: string; message_id: string } | null;
    };

    expect((await claim()).initial_turn).toMatchObject({ turn_token: token, message_id: messageId });
    expect(await ledgerTurns(sessionId)).toEqual([{ turn_token: token, message_id: messageId, state: 'delivering' }]);
    expect(await adoptRuntimeSandboxTurn(sessionId, { runtimeSessionId: 'root', messageId })).toBe('known_message');
    // A daemon restart claims again: still one ledger row.
    expect((await claim()).initial_turn).toMatchObject({ turn_token: token });
    expect(await ledgerTurns(sessionId)).toHaveLength(1);
    expect(await acceptSandboxTurn({ sandboxId: sessionId }, token, { runtimeSessionId: 'root', messageId })).toBe(true);
    expect(await ledgerTurns(sessionId)).toEqual([{ turn_token: token, message_id: messageId, state: 'active' }]);
  });
});

