/**
 * Session speed: how long each step of a boot and of a prompt took, kept in
 * `kortix.session_timings` and sent to PostHog once the row is complete.
 *
 * One row per boot (`start`) and one per prompt (`prompt`). Several processes
 * add their steps to the same row, each from its own clock:
 *
 *   - the API (provision and wake timelines, prompt delivery),
 *   - the box (`boot-timeline` relay at boot, `end` relay at a turn's end),
 *   - the gateway (its request log row, read when a prompt completes),
 *   - the browser that sent the prompt (`POST …/sessions/:id/prompt-timings`).
 *
 * A step is always a duration measured on ONE clock. No step subtracts one
 * machine's timestamp from another's, so clock skew between the browser, the
 * API, the box and the gateway never enters a step. The only derived value,
 * `network_and_render_ms`, is the browser's total minus the sum of the steps
 * on its path; `server_first_output_ms` is the sum of the server's steps.
 *
 * Writes never throw and never delay the caller: a lost step leaves a gap in
 * one row, never a failed prompt or boot.
 */
import { gatewayRequestLogs, projectSessions, sessionSandboxes, sessionTimings } from '@kortix/db';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, or, type SQL, sql } from 'drizzle-orm';

import { pendingFirstPromptIdempotencyKey } from '../session-lifecycle/pending-prompt';
import { runtimeBootEpochMs } from '../session-lifecycle/readiness-clocks';
import { viewModeOn } from '../../config-releases/view-mode';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { captureProductEvent, type ProductEventProperties } from '../../shared/product-analytics';
import { projectsView } from '../../workspaces/rows';

/**
 * Prompt steps, in the order they happen. Each is milliseconds.
 *
 * `client_*` come from the browser, `box_*` from the sandbox daemon,
 * `gateway_*` from the LLM gateway's request log, the rest from the API.
 */
export const PROMPT_STEPS = [
  /** Browser: Enter → the prompt request leaves (attachment uploads, the send queue). */
  'client_send_ms',
  /** API: the prompt row stored → its delivery starts (burst window, the turn ahead of it, the claim). */
  'queue_ms',
  /** API: waiting for the box to take prompts (a new session's boot, a wake). 0 on a running box. */
  'sandbox_wait_ms',
  /** API: settings sync and the hand-off to the box, until the box accepted the turn. */
  'handoff_ms',
  /** Box: the turn was admitted → it started running (work already running in pi). */
  'box_queue_ms',
  /** Box: the turn started → the model request left (config, attachments, context). */
  'box_prep_ms',
  /** Box: the model request left → the reply's first byte came back (network, gateway, model). */
  'box_model_wait_ms',
  /** Gateway: the request arrived → it was sent to the provider. */
  'gateway_prep_ms',
  /** Gateway: dispatch-plan interval through the first reply; includes prior attempts, inter-attempt delays and precommit. */
  'model_first_byte_ms',
  /** Box: the reply started → its first visible content (text, reasoning or a tool call). */
  'first_output_ms',
  /** Box: first visible content → native turn-end hook, including native persistence. Not part of first-output total. */
  'box_first_output_to_native_end_ms',
  /** Box: awaiting the bounded journal flush. Not a storage or terminal acknowledgement. */
  'box_journal_flush_wait_ms',
  /** Browser: Enter → the reply's first content painted. The number a person feels. */
  'client_visible_ms',
  /** Browser: the prompt request left → the API's answer came back. */
  'client_post_ms',
] as const;
export type PromptStep = (typeof PROMPT_STEPS)[number];

/**
 * Start steps (a boot or a wake), in order. Each is milliseconds. The API
 * measures the first group from its provision or wake timeline, the box the
 * `box_*` group from its own boot clock.
 */
export const START_STEPS = [
  /** API, new box: the session row and its settings, before the box is asked for. */
  'settings_ms',
  /** API, new box: the box's row and session token. */
  'row_ms',
  /** API, new box: waiting for the box image. */
  'image_ms',
  /** API, new box: the rest of the wait for the `/workspace` volume to open. */
  'volume_open_ms',
  /** API: Platinum's create (new box) or start (wake) call, until the box runs. Includes the volume mount. */
  'platinum_ms',
  /** API, new box, part of `platinum_ms`: the create request until Platinum answered "running". */
  'platinum_vm_ms',
  /** API, new box, part of `platinum_ms`: the agent port's public URL, when the create did not return it. */
  'platinum_expose_ms',
  /** API, wake: after Platinum's start answered, until the box reported running. */
  'platinum_running_ms',
  /** API: marking the box's rows active. */
  'rows_ms',
  /**
   * The box ran (the API's boot epoch) → its daemon process started: the
   * guest's start, the entrypoint and its `/workspace` check. Measured on the
   * API's clock (the ready report's arrival minus the daemon's own boot
   * time), so it includes the report's network time. 0 when the daemon
   * started before the API saw the box running.
   */
  'box_until_daemon_ms',
  /** Box: the daemon started → its proxy is up. */
  'box_daemon_start_ms',
  /** Box: the proxy is up → the project's config release is on disk and proven. */
  'box_config_ms',
  /** Box: the config is in → the agent runtime (pi) answered. */
  'box_runtime_start_ms',
  /** Box: pi answered → the daemon reported ready (the first prompt's boot claim, the session log). */
  'box_ready_ms',
  /** Box total, not a step: the daemon started → it reported ready. */
  'box_daemon_ms',
  /** API: the box reported ready → the API saw its runtime answer `/start`. */
  'ready_seen_ms',
] as const;
export type StartStep = (typeof START_STEPS)[number];

export type TimingKind = 'start' | 'prompt';
type Steps = Partial<Record<PromptStep | StartStep, number>>;
type Facts = Record<string, string | number | boolean | null>;

/**
 * The key of a session's first prompt when it rode in the create
 * (`pending_prompt` or `initial_prompt`): the drain re-mints that prompt's
 * message id, so neither the browser nor the box knows it at the start.
 */
export const FIRST_PROMPT_KEY = 'first';

/** The prompt row's key: the session and the message id the prompt arrived with, or `FIRST_PROMPT_KEY`. */
export function promptTimingKey(sessionId: string, messageId: string): string {
  return `${sessionId}:${messageId}`;
}

export function startTimingKey(sandboxId: string, bootEpochMs: number): string {
  return `${sandboxId}:${Math.trunc(bootEpochMs)}`;
}

/** Whole, non-negative milliseconds; anything else is dropped. */
export function cleanSteps(steps: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(steps)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 86_400_000) continue;
    out[name] = Math.round(value);
  }
  return out;
}

export interface TimingWrite {
  kind: TimingKind;
  key: string;
  projectId: string;
  sessionId: string;
  messageId?: string | null;
  /** When the prompt reached the API, or the boot began. The earliest write wins. */
  startedAt: Date;
  steps?: Steps | Record<string, unknown>;
  facts?: Facts;
  /** Mark the row complete (the turn ended, or the API saw the runtime answer). */
  completed?: boolean;
}

/**
 * Add steps and facts to a row, creating it on the first write. A step written
 * twice keeps the later value. Never throws.
 */
export async function addTimingSteps(write: TimingWrite): Promise<void> {
  const steps = cleanSteps((write.steps ?? {}) as Record<string, unknown>);
  const facts = write.facts ?? {};
  try {
    await db
      .insert(sessionTimings)
      .values({
        kind: write.kind,
        key: write.key,
        projectId: write.projectId,
        sessionId: write.sessionId,
        messageId: write.messageId ?? null,
        startedAt: write.startedAt,
        steps,
        facts,
        completedAt: write.completed ? new Date() : null,
      })
      .onConflictDoUpdate({
        target: sessionTimings.key,
        set: {
          steps: sql`${sessionTimings.steps} || excluded.steps`,
          // The first writer to name a person keeps the row: a later prompt that
          // reuses the message id cannot re-attribute it.
          facts: sql`case when ${sessionTimings.facts} ? 'person' then ${sessionTimings.facts} || (excluded.facts - 'person') else ${sessionTimings.facts} || excluded.facts end`,
          startedAt: sql`least(${sessionTimings.startedAt}, excluded.started_at)`,
          completedAt: sql`coalesce(${sessionTimings.completedAt}, excluded.completed_at)`,
          updatedAt: sql`now()`,
        },
      });
  } catch (err) {
    logger.warn('[session-timings] write failed', {
      kind: write.kind,
      session_id: write.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type TimingRow = typeof sessionTimings.$inferSelect;

/** How long a completed prompt waits for its browser's steps before it is sent without them. */
export const CLIENT_STEPS_WAIT_MS = 60_000;

/** The server's steps of a prompt, in order: the prompt row stored → the reply's first output. */
const SERVER_PROMPT_PATH: PromptStep[] = [
  'queue_ms',
  'sandbox_wait_ms',
  'handoff_ms',
  'box_queue_ms',
  'box_prep_ms',
  'box_model_wait_ms',
  'first_output_ms',
];

/**
 * Steps derived from a prompt's measured steps. `server_first_output_ms`: the
 * server's steps summed, when the box's last step is in (so the sum is whole);
 * every app has it. `network_and_render_ms`: the browser's total minus every
 * step on its path, when the browser sent its total.
 */
export function derivedPromptSteps(steps: Record<string, number>): Record<string, number> {
  const derived: Record<string, number> = {};
  const server = SERVER_PROMPT_PATH.reduce((sum, name) => sum + (steps[name] ?? 0), 0);
  if (steps.first_output_ms !== undefined) derived.server_first_output_ms = server;
  const total = steps.client_visible_ms;
  if (total !== undefined) derived.network_and_render_ms = Math.max(0, total - (steps.client_send_ms ?? 0) - server);
  return derived;
}

/** Facts a row keeps for itself: who to send it as, ids and clocks. Never event properties. */
const UNSENT_FACTS = new Set(['person', 'account', 'turn_message_id', 'first_message_id', 'answered_at_ms', 'box_reported_at_ms', 'gateway_attempt_count']);

/** What a row sends to PostHog: steps, derived steps and facts. Never a person id. */
export function timingEventProperties(row: Pick<TimingRow, 'projectId' | 'sessionId' | 'steps' | 'facts'>): ProductEventProperties {
  const facts = Object.fromEntries(
    Object.entries((row.facts ?? {}) as Facts).filter(([name]) => !UNSENT_FACTS.has(name)),
  );
  const steps = row.steps ?? {};
  return {
    project_id: row.projectId,
    session_id: row.sessionId,
    ...facts,
    ...steps,
    ...derivedPromptSteps(steps),
  };
}

/**
 * Send one completed prompt row to PostHog, once. Only a person's session
 * reports (`initiator_type = member`, product-analytics rule 8); every other
 * row is marked sent without an event, so the sweep does not read it again.
 */
async function emitPromptRow(claimed: TimingRow): Promise<void> {
  const row = await withGatewaySteps(claimed, true);
  logSentRow(row);
  const [session] = await db
    .select({
      createdBy: projectSessions.createdBy,
      initiatorType: projectSessions.initiatorType,
      accountId: projectSessions.accountId,
    })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, row.sessionId))
    .limit(1);
  if (!session?.createdBy || session.initiatorType !== 'member') return;
  // The sender when known (a colleague's prompt in a shared session), else the session's owner.
  const person = ((row.facts ?? {}) as Facts).person;
  captureProductEvent({
    userId: typeof person === 'string' ? person : session.createdBy,
    accountId: session.accountId,
    event: 'reply_started',
    dedupeKey: `reply_started:${row.key}`,
    timestamp: row.startedAt,
    properties: timingEventProperties(row),
  });
}

/**
 * One log line per sent record, every session included (triggers and agents
 * too, which send no event): Better Stack alerts and ad-hoc queries read it.
 */
function logSentRow(row: TimingRow): void {
  const attempts = row.facts?.gateway_attempt_count;
  logger.info('[session-timings] record', {
    kind: row.kind,
    ...timingEventProperties(row),
    ...(typeof attempts === 'number' && attempts > 0 ? { gateway_attempt_count: attempts } : {}),
  });
}

/** Claim rows for sending: set `emitted_at` where it is still null, so one process sends each. */
async function claimForEmit(where: SQL | undefined): Promise<TimingRow[]> {
  return db
    .update(sessionTimings)
    .set({ emittedAt: sql`now()` })
    .where(and(isNull(sessionTimings.emittedAt), where))
    .returning();
}

/**
 * Send a prompt row now if it is complete and the browser's steps are in, or
 * none will come (a CLI, a trigger, a channel). Called when the turn ends and
 * when the browser reports. Never throws.
 */
export async function emitPromptTimingIfReady(key: string): Promise<void> {
  try {
    const [current] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, key)).limit(1);
    if (!current || current.emittedAt !== null || current.completedAt === null) return;
    await withGatewaySteps(current, false);
    const rows = await claimForEmit(
      and(
        eq(sessionTimings.key, key),
        eq(sessionTimings.kind, 'prompt'),
        isNotNull(sessionTimings.completedAt),
        // The browser's steps are in, or no browser sends any (only the web
        // and desktop apps report theirs).
        or(
          sql`${sessionTimings.steps} ? 'client_visible_ms'`,
          sql`coalesce(${sessionTimings.facts}->>'client', '') not in ('web', 'desktop')`,
        ),
        // The gateway's row is in. It is written after the model's stream
        // ends, often after the turn's end relay; the sweep sends the rest.
        or(
          sql`${sessionTimings.steps} ? 'model_first_byte_ms'`,
          sql`${sessionTimings.facts} ? 'gateway_missing'`,
        ),
      ),
    );
    for (const row of rows) await emitPromptRow(row);
  } catch (err) {
    logger.warn('[session-timings] emit failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * The sweep: send every prompt row that completed more than
 * `CLIENT_STEPS_WAIT_MS` ago without its browser steps (the tab closed, or
 * the mobile app, which sends `source: ui` and no steps). Returns how many it
 * claimed.
 */
export async function emitDuePromptTimings(limit = 500): Promise<number> {
  const due = db
    .select({ id: sessionTimings.id })
    .from(sessionTimings)
    .where(
      and(
        isNull(sessionTimings.emittedAt),
        eq(sessionTimings.kind, 'prompt'),
        lt(sessionTimings.completedAt, sql`now() - make_interval(secs => ${CLIENT_STEPS_WAIT_MS / 1000})`),
      ),
    )
    .limit(limit);
  const rows = await claimForEmit(inArray(sessionTimings.id, due));
  for (const row of rows) await emitPromptRow(row).catch(() => {});
  return rows.length;
}

/** Rows are kept 90 days. Deletes at most `limit` per call; returns how many. */
export const SESSION_TIMINGS_RETENTION_DAYS = 90;
export async function deleteExpiredTimings(limit = 5_000): Promise<number> {
  const rows = (await db.execute(sql`
    DELETE FROM kortix.session_timings
    WHERE id IN (
      SELECT id FROM kortix.session_timings
      WHERE created_at < now() - make_interval(days => ${SESSION_TIMINGS_RETENTION_DAYS})
      LIMIT ${limit}
    )
    RETURNING id
  `)) as unknown as Array<{ id: string }>;
  return rows.length;
}

/** A row's fact as a number, or null. */
function numberFact(row: Pick<TimingRow, 'facts'> | undefined, name: string): number | null {
  const value = ((row?.facts ?? {}) as Facts)[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function readTimingRow(key: string): Promise<TimingRow | undefined> {
  const [row] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, key)).limit(1);
  return row;
}

/**
 * Send one boot's `session_started`, once: the existing event (`boot_ms`,
 * `stage`), now with the boot's steps. It is sent as the person who opened the
 * session (`facts.person`), at the moment the runtime first answered.
 */
function emitStartRow(row: TimingRow): void {
  logSentRow(row);
  const facts = (row.facts ?? {}) as Facts;
  if (typeof facts.person !== 'string' || typeof facts.account !== 'string') return;
  const answeredAt = numberFact(row, 'answered_at_ms');
  captureProductEvent({
    userId: facts.person,
    accountId: facts.account,
    event: 'session_started',
    // The key is `${sandboxId}:${bootEpochMs}`, the event's dedupe key since before the steps.
    dedupeKey: row.key,
    ...(answeredAt !== null ? { timestamp: new Date(answeredAt) } : {}),
    properties: { ...timingEventProperties(row), stage: 'ready' },
  });
}

/**
 * Send a boot row now if its runtime answered and the box's report is in, or
 * none comes: only a new box's daemon reports its boot (a wake restores the
 * running daemon). Never throws.
 */
async function emitStartTimingIfReady(key: string): Promise<void> {
  try {
    const rows = await claimForEmit(
      and(
        eq(sessionTimings.key, key),
        eq(sessionTimings.kind, 'start'),
        isNotNull(sessionTimings.completedAt),
        sql`${sessionTimings.facts} ? 'person'`,
        or(
          sql`${sessionTimings.facts}->>'path' is distinct from 'new'`,
          sql`${sessionTimings.steps} ? 'box_daemon_ms'`,
        ),
      ),
    );
    for (const row of rows) emitStartRow(row);
  } catch (err) {
    logger.warn('[session-timings] start emit failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** The sweep's start half: boots whose runtime answered over a minute ago and whose box never reported. */
export async function emitDueStartTimings(limit = 500): Promise<number> {
  const due = db
    .select({ id: sessionTimings.id })
    .from(sessionTimings)
    .where(
      and(
        isNull(sessionTimings.emittedAt),
        eq(sessionTimings.kind, 'start'),
        sql`${sessionTimings.facts} ? 'person'`,
        lt(sessionTimings.completedAt, sql`now() - make_interval(secs => ${CLIENT_STEPS_WAIT_MS / 1000})`),
      ),
    )
    .limit(limit);
  const rows = await claimForEmit(inArray(sessionTimings.id, due));
  for (const row of rows) emitStartRow(row);
  return rows.length;
}

/**
 * The runtime of a boot answered `/start` for the first time
 * (`session-open-readiness.ts`, `markRuntimeAnswered`): the boot is complete,
 * and `session_started` goes out once the box's own report is in. A boot with
 * no epoch sends the event at once, without steps, as before. Never throws.
 */
export async function recordSessionStarted(input: {
  userId: string;
  accountId: string;
  sandboxId: string;
  projectId: string;
  sessionId: string;
  provider: string | null;
  bootMs: number | null;
  bootEpochMs: number | null;
  afterWake: boolean;
}): Promise<void> {
  const base = {
    project_id: input.projectId,
    session_id: input.sessionId,
    provider: input.provider,
    boot_ms: input.bootMs,
  };
  if (input.bootEpochMs === null) {
    captureProductEvent({
      userId: input.userId,
      accountId: input.accountId,
      event: 'session_started',
      dedupeKey: `${input.sandboxId}:unknown`,
      properties: { ...base, stage: 'ready' },
    });
    return;
  }
  try {
    const key = startTimingKey(input.sandboxId, input.bootEpochMs);
    const current = await readTimingRow(key);
    const answeredAtMs = Date.now();
    const reportedAt = numberFact(current, 'box_reported_at_ms');
    const currentPath = ((current?.facts ?? {}) as Facts).path;
    await addTimingSteps({
      kind: 'start',
      key,
      projectId: input.projectId,
      sessionId: input.sandboxId,
      startedAt: new Date(input.bootEpochMs),
      steps: reportedAt !== null ? { ready_seen_ms: answeredAtMs - reportedAt } : {},
      facts: {
        person: input.userId,
        account: input.accountId,
        provider: input.provider,
        boot_ms: input.bootMs,
        answered_at_ms: answeredAtMs,
        // A boot the API did not time (an in-place restart): no box report is expected.
        ...(typeof currentPath === 'string' ? {} : { path: input.afterWake ? 'wake' : 'restart' }),
      },
      completed: true,
    });
    await emitStartTimingIfReady(key);
  } catch (err) {
    logger.warn('[session-timings] session start failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** `TurnTiming.first_output` in `@kortix/api-contract` (`runtime-relay.ts`). */
const FIRST_OUTPUTS = new Set(['text', 'reasoning', 'tool']);
/** A runtime message id: `msg_` and up to 64 letters and digits. */
const WIRE_MESSAGE_ID = /^msg_[A-Za-z0-9]{1,64}$/;

/** Boot marks that end the config step, newest wins. */
const CONFIG_DONE_MARKS = ['config-release-proven', 'config-release-fetched', 'config-release-published'];
/** A report whose daemon started this long after the boot epoch belongs to a later daemon start. */
const STALE_BOOT_REPORT_MS = 10 * 60_000;

/**
 * The box's boot steps from its daemon's ready report (`POST
 * /platform/boot-timeline`). Marks are ms since the daemon started, on the
 * box's clock; only `box_until_daemon_ms` mixes in the API's clock. Only the
 * first report of a boot counts: a daemon restart on the same boot is not a
 * boot. Never throws.
 */
export async function recordBootRelayTiming(input: {
  sandboxId: string;
  timeline: Array<{ label: string; atMs: number }>;
  receivedAtMs: number;
}): Promise<void> {
  try {
    const [box] = await db
      .select({
        projectId: sessionSandboxes.projectId,
        sessionId: sessionSandboxes.sessionId,
        metadata: sessionSandboxes.metadata,
        projectMetadata: projectsView.metadata,
      })
      .from(sessionSandboxes)
      .leftJoin(projectsView, eq(projectsView.projectId, sessionSandboxes.projectId))
      .where(eq(sessionSandboxes.sandboxId, input.sandboxId))
      .limit(1);
    if (!box?.sessionId) return;
    const epochMs = runtimeBootEpochMs((box.metadata ?? {}) as Record<string, unknown>);
    if (epochMs === null) return;
    const at = new Map<string, number>();
    for (const mark of input.timeline) if (!at.has(mark.label)) at.set(mark.label, mark.atMs);
    const ready = at.get('runtime-ready');
    if (ready === undefined) return;
    const untilDaemon = input.receivedAtMs - epochMs - ready;
    if (untilDaemon > STALE_BOOT_REPORT_MS) return;
    const key = startTimingKey(input.sandboxId, epochMs);
    const current = await readTimingRow(key);
    if (numberFact(current, 'box_reported_at_ms') !== null) return;

    const proxyUp = at.get('proxy-up');
    const configDone = CONFIG_DONE_MARKS.map((label) => at.get(label)).find((ms) => ms !== undefined);
    const configSource = at.has('config-release-published') ? 'published' : at.has('config-release-fetched') ? 'route' : null;
    const piReady = at.get('pi-ready');
    const answeredAt = numberFact(current, 'answered_at_ms');
    const steps: Record<string, number | undefined> = {
      // Below 0: the daemon started while Platinum's create was still answering (it overlaps platinum_ms).
      box_until_daemon_ms: Math.max(0, untilDaemon),
      box_daemon_start_ms: proxyUp,
      box_config_ms: configDone !== undefined && proxyUp !== undefined ? configDone - proxyUp : undefined,
      box_runtime_start_ms: piReady !== undefined ? piReady - (configDone ?? proxyUp ?? 0) : undefined,
      box_ready_ms: piReady !== undefined ? ready - piReady : undefined,
      box_daemon_ms: ready,
      ready_seen_ms: answeredAt !== null ? answeredAt - input.receivedAtMs : undefined,
    };
    await addTimingSteps({
      kind: 'start',
      key,
      projectId: box.projectId,
      sessionId: box.sessionId,
      startedAt: new Date(epochMs),
      steps,
      facts: {
        box_reported_at_ms: input.receivedAtMs,
        initial_prompt: at.has('initial-prompt-delivered'),
        // Drive-style access (A5.4): does the box hold its agent's view, and did it ask the API for its config?
        path_access: viewModeOn({ metadata: box.projectMetadata }),
        ...(configSource ? { config_source: configSource } : {}),
      },
    });
    await emitStartTimingIfReady(key);
  } catch (err) {
    logger.warn('[session-timings] boot report failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * The row key of an inbox prompt: the session's first prompt, or its arrival
 * message id. The first prompt is the row the session create made
 * (`pendingFirstPromptIdempotencyKey`), never a value a caller types, and only
 * when the create left a first record: otherwise the prompt fills its own.
 */
async function inboxPromptTimingKey(
  sessionId: string,
  idempotencyKey: string | null | undefined,
  payload: { wireMessageId?: unknown },
  fallbackMessageId: string | undefined,
): Promise<string | null> {
  if (idempotencyKey === pendingFirstPromptIdempotencyKey(sessionId)) {
    const firstKey = promptTimingKey(sessionId, FIRST_PROMPT_KEY);
    // A failed read leaves the steps on the prompt's own record: callers never await a throw.
    const [first] = await db
      .select({ id: sessionTimings.id })
      .from(sessionTimings)
      .where(eq(sessionTimings.key, firstKey))
      .limit(1)
      .catch(() => []);
    if (first) return firstKey;
  }
  const arrival = typeof payload.wireMessageId === 'string' ? payload.wireMessageId : fallbackMessageId;
  return arrival ? promptTimingKey(sessionId, arrival) : null;
}

/** Deliver timeline marks that wait for the box: a wake, or a boot still running. */
const SANDBOX_WAIT_MARKS = new Set(['open-ready']);

/**
 * The drain delivered an inbox prompt (`queued-continue-delivery.ts`): its
 * queue wait, its wait for the box and its hand-off, from the deliver timeline.
 */
export async function recordPromptDelivery(input: {
  sessionId: string;
  projectId: string;
  /** The inbox row's idempotency key: it names the session create's first prompt. */
  idempotencyKey: string | null;
  payload: { clientMessageId?: unknown; wireMessageId?: unknown };
  /** The message id the box got (a re-mint changes it). The turn-end relay names it. */
  forwardedMessageId: string | undefined;
  queuedAt: Date;
  queueWaitMs: number;
  timeline: { totalMs: number; marks: Array<{ label: string; deltaMs: number }> };
  source: string;
}): Promise<void> {
  const key = await inboxPromptTimingKey(input.sessionId, input.idempotencyKey, input.payload, input.forwardedMessageId);
  if (!key) return;
  const sandboxWait = input.timeline.marks
    .filter((mark) => SANDBOX_WAIT_MARKS.has(mark.label))
    .reduce((sum, mark) => sum + mark.deltaMs, 0);
  await addTimingSteps({
    kind: 'prompt',
    key,
    projectId: input.projectId,
    sessionId: input.sessionId,
    messageId: typeof input.payload.wireMessageId === 'string' ? input.payload.wireMessageId : (input.forwardedMessageId ?? null),
    startedAt: input.queuedAt,
    steps: {
      queue_ms: input.queueWaitMs,
      sandbox_wait_ms: sandboxWait,
      handoff_ms: Math.max(0, input.timeline.totalMs - sandboxWait),
    },
    facts: {
      source: input.source,
      ...(input.forwardedMessageId ? { turn_message_id: input.forwardedMessageId } : {}),
      ...(sandboxWait > 0 ? { woke: true } : {}),
      delivery: 'drain',
    },
  });
}

/**
 * The box claimed the session's first prompt at boot (`boot-claim.ts`): the
 * prompt waited from its arrival until the box asked for it.
 */
export async function recordPromptBootClaim(input: {
  sessionId: string;
  projectId: string;
  /** The inbox row's idempotency key: it names the session create's first prompt. */
  idempotencyKey: string | null;
  payload: { clientMessageId?: unknown; wireMessageId?: unknown };
  claimedMessageId: string | undefined;
  queuedAt: Date;
  claimHandledMs: number;
  source: string;
}): Promise<void> {
  const key = await inboxPromptTimingKey(input.sessionId, input.idempotencyKey, input.payload, input.claimedMessageId);
  if (!key) return;
  await addTimingSteps({
    kind: 'prompt',
    key,
    projectId: input.projectId,
    sessionId: input.sessionId,
    messageId: input.claimedMessageId ?? null,
    startedAt: input.queuedAt,
    steps: {
      queue_ms: 0,
      sandbox_wait_ms: Math.max(0, Date.now() - input.queuedAt.getTime() - input.claimHandledMs),
      handoff_ms: input.claimHandledMs,
    },
    facts: {
      source: input.source,
      ...(input.claimedMessageId ? { turn_message_id: input.claimedMessageId } : {}),
      delivery: 'boot_claim',
    },
  });
}

/**
 * The box claimed the create's `initial_prompt` at boot (`claimInitialTurn`):
 * the first prompt of the CLI, a trigger or an eval. It has no inbox row, so
 * the create's first record is its record; the prompt waited from the create
 * until the box asked for it. A daemon restart claims again: the first claim's
 * steps stay. A session whose create kept no first record gets none.
 */
export async function recordInitialPromptClaim(input: {
  sessionId: string;
  projectId: string;
  turnMessageId: string;
  claimHandledMs: number;
}): Promise<void> {
  const key = promptTimingKey(input.sessionId, FIRST_PROMPT_KEY);
  const [first] = await db
    .select({ startedAt: sessionTimings.startedAt, steps: sessionTimings.steps })
    .from(sessionTimings)
    .where(eq(sessionTimings.key, key))
    .limit(1)
    .catch(() => []);
  if (!first || (first.steps as Record<string, unknown> | null)?.sandbox_wait_ms !== undefined) return;
  await addTimingSteps({
    kind: 'prompt',
    key,
    projectId: input.projectId,
    sessionId: input.sessionId,
    startedAt: first.startedAt,
    steps: {
      queue_ms: 0,
      sandbox_wait_ms: Math.max(0, Date.now() - first.startedAt.getTime() - input.claimHandledMs),
      handoff_ms: input.claimHandledMs,
    },
    facts: { turn_message_id: input.turnMessageId, delivery: 'initial_claim' },
  });
}

/**
 * The gateway's share of a prompt: preparation and the recorded dispatch-plan
 * interval (prior attempts, delays between them and precommit included), not
 * pure provider computation. Both come from the turn's first model call. The row names
 * the call's assistant message (`metadata.messageId`) and the prompt
 * (`metadata.turnId`). Claude subscription calls carry neither id, so their
 * prompts have no gateway steps (`facts.gateway_missing`).
 */
async function gatewayStepsFor(row: TimingRow): Promise<{ steps: Record<string, number>; facts: Facts } | null> {
  const facts = (row.facts ?? {}) as Facts;
  const assistantMessageId = typeof facts.first_message_id === 'string' ? facts.first_message_id : null;
  const turnMessageId = typeof facts.turn_message_id === 'string' ? facts.turn_message_id : row.messageId;
  if (!assistantMessageId && !turnMessageId) return null;
  const [log] = await db
    .select({ metadata: gatewayRequestLogs.metadata, provider: gatewayRequestLogs.provider, model: gatewayRequestLogs.resolvedModel, attempts: gatewayRequestLogs.attempts })
    .from(gatewayRequestLogs)
    .where(
      and(
        eq(gatewayRequestLogs.projectId, row.projectId),
        eq(gatewayRequestLogs.sessionId, row.sessionId),
        gte(gatewayRequestLogs.createdAt, row.startedAt),
        assistantMessageId
          ? sql`${gatewayRequestLogs.metadata}->>'messageId' = ${assistantMessageId}`
          : sql`${gatewayRequestLogs.metadata}->>'turnId' = ${turnMessageId}`,
      ),
    )
    .orderBy(asc(gatewayRequestLogs.createdAt))
    .limit(1);
  if (!log) return null;
  const timing = ((log.metadata ?? {}) as { timing?: Record<string, unknown> }).timing ?? {};
  return {
    steps: cleanSteps({ gateway_prep_ms: timing.prep_ms, model_first_byte_ms: timing.upstream_response_ms }),
    facts: { provider: log.provider, model: log.model, ...(log.attempts > 0 ? { gateway_attempt_count: log.attempts } : {}) },
  };
}

/**
 * The row with its gateway steps filled in when the log row exists by now;
 * stored too. `final`: the last look (the row is being sent), so a row still
 * missing is marked `gateway_missing`.
 */
async function withGatewaySteps(row: TimingRow, final: boolean): Promise<TimingRow> {
  if (row.kind !== 'prompt' || (row.steps ?? {}).model_first_byte_ms !== undefined) return row;
  const found = await gatewayStepsFor(row).catch(() => null);
  if (!found && !final) return row;
  const steps = found?.steps ?? {};
  const facts = found?.facts ?? { gateway_missing: true };
  const [updated] = await db
    .update(sessionTimings)
    .set({
      steps: sql`${sessionTimings.steps} || ${JSON.stringify(steps)}::jsonb`,
      facts: sql`${sessionTimings.facts} || ${JSON.stringify(facts)}::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(eq(sessionTimings.id, row.id))
    .returning()
    .catch(() => []);
  return updated ?? { ...row, steps: { ...row.steps, ...steps }, facts: { ...row.facts, ...facts } };
}

/** The steps the box reports with a turn's end (`end` relay, `timing`). */
export const BOX_TURN_TIMING_FIELDS = {
  queue_ms: 'box_queue_ms',
  prep_ms: 'box_prep_ms',
  model_wait_ms: 'box_model_wait_ms',
  first_output_ms: 'first_output_ms',
  first_output_to_native_end_ms: 'box_first_output_to_native_end_ms',
  journal_flush_wait_ms: 'box_journal_flush_wait_ms',
} as const;

/**
 * A turn ended (`end` relay): add the box's steps, mark the prompt complete
 * and send it if nothing else is due. The prompt is found by the message the
 * box answered; a first prompt the box took from its boot claim
 * (`initial_prompt`) is the session's `first` row. An end that names no
 * known prompt writes nothing. Never throws.
 */
export async function recordPromptTurnEnd(input: {
  sessionId: string;
  projectId: string;
  turnMessageId: string;
  /** The relay's `timing`, as the box sent it. */
  boxTiming: Record<string, unknown> | undefined;
}): Promise<void> {
  try {
    const [match] = await db
      .select({ key: sessionTimings.key, startedAt: sessionTimings.startedAt })
      .from(sessionTimings)
      .where(
        and(
          eq(sessionTimings.sessionId, input.sessionId),
          eq(sessionTimings.kind, 'prompt'),
          or(
            eq(sessionTimings.messageId, input.turnMessageId),
            sql`${sessionTimings.facts}->>'turn_message_id' = ${input.turnMessageId}`,
            and(
              eq(sessionTimings.key, promptTimingKey(input.sessionId, FIRST_PROMPT_KEY)),
              sql`not (${sessionTimings.facts} ? 'turn_message_id')`,
            ),
          ),
        ),
      )
      // An exact message match before the unclaimed first row.
      .orderBy(sql`(${sessionTimings.key} = ${promptTimingKey(input.sessionId, FIRST_PROMPT_KEY)})`, desc(sessionTimings.createdAt))
      .limit(1);
    // Every prompt has a row by its turn's end (arrival, create or delivery). An
    // end that names no known prompt (an in-box subagent's) is not one.
    if (!match) return;
    const key = match.key;
    const box = input.boxTiming ?? {};
    const steps: Record<string, unknown> = {};
    for (const [field, step] of Object.entries(BOX_TURN_TIMING_FIELDS)) steps[step] = box[field];
    await addTimingSteps({
      kind: 'prompt',
      key,
      projectId: input.projectId,
      sessionId: input.sessionId,
      startedAt: match.startedAt,
      steps,
      facts: {
        turn_message_id: input.turnMessageId,
        // The box's report is free-form JSON: keep only the values the contract allows.
        ...(typeof box.first_message_id === 'string' && WIRE_MESSAGE_ID.test(box.first_message_id)
          ? { first_message_id: box.first_message_id }
          : {}),
        ...(typeof box.first_output === 'string' && FIRST_OUTPUTS.has(box.first_output) ? { first_output: box.first_output } : {}),
      },
      completed: true,
    });
    await emitPromptTimingIfReady(key);
  } catch (err) {
    logger.warn('[session-timings] turn end failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Provision timeline marks → start steps. `provider-create:<n>x` is matched by its prefix. */
const PROVISION_MARK_STEPS: Array<[prefix: string, step: StartStep]> = [
  ['row+tokens', 'row_ms'],
  ['image-cached', 'image_ms'],
  ['image-built', 'image_ms'],
  ['workspace-volume', 'volume_open_ms'],
  ['provider-create', 'platinum_ms'],
  ['row-active', 'rows_ms'],
];

/** Wake timeline marks → start steps. */
const WAKE_MARK_STEPS: Array<[prefix: string, step: StartStep]> = [
  ['provider-start', 'platinum_ms'],
  ['archive-restore', 'platinum_ms'],
  ['provider-running', 'platinum_running_ms'],
  ['rows-active', 'rows_ms'],
];

function stepsFromMarks(
  marks: Array<{ label: string; deltaMs: number }>,
  table: Array<[prefix: string, step: StartStep]>,
): Record<string, number> {
  const steps: Record<string, number> = {};
  for (const mark of marks) {
    const match = table.find(([prefix]) => mark.label === prefix || mark.label.startsWith(`${prefix}:`));
    if (match) steps[match[1]] = (steps[match[1]] ?? 0) + mark.deltaMs;
  }
  return steps;
}

/** The boot epoch an ISO stamp names, or null. */
function epochMs(stamp: unknown): number | null {
  if (typeof stamp !== 'string') return null;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A new box became active (`session-sandbox.ts` `activateProvisionedSandbox`):
 * the API's steps of its boot. The row's key is the boot epoch every replica
 * reads (`initSucceededAt`, `readiness-clocks.ts`).
 */
export async function recordProvisionTiming(input: {
  sandboxId: string;
  projectId: string;
  /** `initSucceededAt`, the epoch of this boot. */
  initSucceededAt: unknown;
  timeline: { totalMs: number; marks: Array<{ label: string; deltaMs: number }> };
  providerTiming?: Record<string, number>;
  provider: string;
  attempts: number;
}): Promise<void> {
  const epoch = epochMs(input.initSucceededAt);
  if (epoch === null) return;
  await addTimingSteps({
    kind: 'start',
    key: startTimingKey(input.sandboxId, epoch),
    projectId: input.projectId,
    sessionId: input.sandboxId,
    startedAt: new Date(epoch - input.timeline.totalMs),
    steps: { ...stepsFromMarks(input.timeline.marks, PROVISION_MARK_STEPS), ...(input.providerTiming ?? {}) },
    facts: {
      path: 'new',
      provider: input.provider,
      attempts: input.attempts,
      image: input.timeline.marks.some((mark) => mark.label === 'image-built') ? 'built' : 'cached',
      volume: input.timeline.marks.some((mark) => mark.label === 'workspace-volume'),
      api_ms: input.timeline.totalMs,
    },
  });
}

/**
 * A stopped box woke (`resume-stopped-sandbox.ts`): the API's steps of the
 * wake. The key's epoch is `providerRunningConfirmedAt`, which the wake
 * stamped just before.
 */
export async function recordWakeTiming(input: {
  sandboxId: string;
  bootEpochMs: number;
  timeline: { totalMs: number; marks: Array<{ label: string; deltaMs: number }> };
  provider: string;
}): Promise<void> {
  const [box] = await db
    .select({ projectId: sessionSandboxes.projectId })
    .from(sessionSandboxes)
    .where(eq(sessionSandboxes.sandboxId, input.sandboxId))
    .limit(1)
    .catch(() => []);
  if (!box?.projectId) return;
  await addTimingSteps({
    kind: 'start',
    key: startTimingKey(input.sandboxId, input.bootEpochMs),
    projectId: box.projectId,
    sessionId: input.sandboxId,
    startedAt: new Date(Date.now() - input.timeline.totalMs),
    steps: stepsFromMarks(input.timeline.marks, WAKE_MARK_STEPS),
    facts: {
      path: 'wake',
      provider: input.provider,
      restore: input.timeline.marks.some((mark) => mark.label === 'archive-restore'),
      api_ms: input.timeline.totalMs,
    },
  });
}

/** The steps a browser reports for its own prompt: measured on its clock, from Enter. */
export const CLIENT_PROMPT_STEPS = ['client_send_ms', 'client_post_ms', 'client_visible_ms'] as const;

/**
 * A browser's steps for a prompt its person sent (`POST
 * /sessions/:id/prompt-timings`). Adds only the client steps, only to a prompt
 * record of this session whose sender is `personId`, then sends the record if
 * the turn already ended. False when there is no such record.
 */
export async function recordClientPromptSteps(input: {
  projectId: string;
  sessionId: string;
  /** The prompt's message id, or null for the session's first prompt (sent with the create). */
  messageId: string | null;
  personId: string;
  steps: Partial<Record<(typeof CLIENT_PROMPT_STEPS)[number], number>>;
}): Promise<boolean> {
  const key = promptTimingKey(input.sessionId, input.messageId ?? FIRST_PROMPT_KEY);
  const steps = cleanSteps(
    Object.fromEntries(CLIENT_PROMPT_STEPS.map((name) => [name, input.steps[name]])) as Record<string, unknown>,
  );
  if (Object.keys(steps).length === 0) return false;
  const updated = await db
    .update(sessionTimings)
    .set({ steps: sql`${sessionTimings.steps} || ${JSON.stringify(steps)}::jsonb`, updatedAt: sql`now()` })
    .where(
      and(
        eq(sessionTimings.key, key),
        eq(sessionTimings.kind, 'prompt'),
        eq(sessionTimings.projectId, input.projectId),
        eq(sessionTimings.sessionId, input.sessionId),
        sql`${sessionTimings.facts}->>'person' = ${input.personId}`,
      ),
    )
    .returning({ id: sessionTimings.id });
  if (updated.length === 0) return false;
  await emitPromptTimingIfReady(key);
  return true;
}
