/**
 * A composer's first prompt, claimed by its session's box at boot.
 *
 * The CLI, a trigger and an eval hand their first prompt to the box's boot
 * claim (`initial_prompt`, `claimInitialTurn`). The composer's first prompt is
 * an inbox row (`pending-prompt.ts`), and the drain used to push it once the box
 * was ready: a relay, an open, an env push and the prompt POST, one after
 * another. This module lets the box take that row at boot instead.
 *
 * THE LOCK IS THE ROW. `session-create.ts` writes the row with a boot hold
 * (`payload.bootClaimUntil`, `bootClaimHoldEligible`) and makes it due at the
 * hold's end, so no drain takes it before. Three statements can end the hold.
 * Each is one conditional UPDATE of that row, and each requires `queued` and
 * the hold in its WHERE and removes the hold in its SET:
 *  - the box's claim (`claimBootPrompt`): `queued` → `succeeded` + forwarded;
 *  - the drain's claim (`claimDueLifecycleCommands`): `queued` → `running`;
 *  - the release (`releaseBootHold`): the hold goes and the row is due now.
 * An agent session's edit of the waiting row (`editInboxPrompt`) also drops the
 * hold and makes the row due now: the text is no longer the person's own.
 * Postgres re-checks a concurrent UPDATE's WHERE against the row the first one
 * committed, so exactly one of them takes the row, and none can take it twice:
 * the hold never comes back.
 *
 * After the box's claim the row is an ordinary forwarded prompt with a
 * `delivering` turn record and ledger row, as the proxy leaves one it posted,
 * and the existing machinery owns it. Acceptance (`turn_accepted` → `acceptSandboxTurn`)
 * closes it `delivered`. A box that dies or restarts before acceptance leaves a
 * `delivering` turn record: the same daemon re-claims it here (same token, same
 * message id, which pi admits once), and a lost box is settled by the reaper,
 * whose never-ran end requeues the row (`requeueAbandonedPrompt`) for the drain.
 * A live daemon whose claim answer never arrived (it stopped reading after 15 s)
 * boots without the prompt and says so in its boot timeline; that relay gives
 * the prompt back to the drain at once (`recoverUnadmittedBootClaim`).
 */
import { randomUUID } from 'node:crypto';
import { projectSessions, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { type SQL, and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { qualifiedColumn } from '../../shared/sql-qualified-column';
import { effortVariantForPrompt } from '../lib/effort-default';
import { inboxPromptPersonId, promptAuthorName } from '../lib/prompt-author';
import { DEFAULT_AGENT_SENTINEL } from '../../sandbox-proxy/prompt-body';
import { recordSessionActivity } from '../session-activity';
import { recordPromptBootClaim } from '../speed/session-timings';
import { initialSandboxTurnMetadata } from '../session-turn-ledger';
import { abandonSandboxTurn } from '../sandbox-turn-lifecycle';
import { requeueAbandonedPrompt } from './redelivery';
import { promptAgent } from './agent-availability';
import { forwardedSql, notHeldSql } from './delivery-state';
import type { QueuedContinueSessionPayload } from './prompt-payload';

const commands = sessionLifecycleCommands;
/** `RUNNING_SANDBOX_STATUSES`: the states whose turn records mean anything. */
const BOX_RUNNING: Array<'active' | 'provisioning'> = ['active', 'provisioning'];

/** The hold is on the row and has not ended. */
const bootHoldLive = sql`${commands.payload} ? 'bootClaimUntil'
  AND (${commands.payload}->>'bootClaimUntil')::timestamptz > now()`;

/**
 * How long a claim may take before it leaves the prompt to the drain. The
 * daemon reads the answer under a 15 s timeout that covers the body
 * (harness/shared/turn-relay.ts): a row taken later than that is answered to a
 * box that is no longer reading, and the prompt waits for the box's next boot.
 */
export const BOOT_CLAIM_ANSWER_BUDGET_MS = 8_000;

/** The `initial_turn` a box receives for a claimed composer prompt. */
export interface BootPromptClaim {
  prompt: string;
  turnToken: string;
  messageId: string;
  /** The Kortix turn route body the proxy would forward (`withTurnStartLayers`). */
  body: Record<string, unknown>;
}

class NoRunningBox extends Error {}

/**
 * The box's claim of its session's held first prompt, or null when there is
 * none to take: no held row, the hold ended, a drain or a Stop took it first.
 * `sandboxId` is the authenticated box; only that box's record is written.
 */
export async function claimBootPrompt(input: {
  sessionId: string;
  sandboxId: string;
  projectId: string;
  agentName: string | null;
  /** Test seam: how long the claim may take before it leaves the row to the drain. */
  answerBudgetMs?: number;
}): Promise<BootPromptClaim | null> {
  const startedMs = Date.now();
  const [row] = await db
    .select({
      commandId: commands.commandId,
      accountId: commands.accountId,
      status: commands.status,
      source: commands.source,
      actorUserId: commands.actorUserId,
      payload: commands.payload,
      result: commands.result,
      createdAt: commands.createdAt,
      idempotencyKey: commands.idempotencyKey,
    })
    .from(commands)
    .where(
      and(
        eq(commands.sessionId, input.sessionId),
        eq(commands.commandType, 'continue_session'),
        or(
          and(eq(commands.status, 'queued'), notHeldSql, bootHoldLive),
          // A claim this box already holds: a lost answer, a daemon restart.
          and(eq(commands.status, 'succeeded'), forwardedSql, sql`${commands.result} ? 'boot_turn_token'`),
        ),
      ),
    )
    .orderBy(asc(commands.createdAt))
    .limit(1);
  if (!row) return null;
  const payload = (row.payload ?? {}) as unknown as QueuedContinueSessionPayload;
  const messageId = payload.wireMessageId;
  if (!messageId || !row.actorUserId) return null;

  if (row.status === 'succeeded') {
    const token = (row.result as { boot_turn_token?: unknown } | null)?.boot_turn_token;
    if (typeof token !== 'string' || !(await bootTurnStillDelivering(input.sandboxId, token))) return null;
    const body = await bootPromptBody({ ...input, accountId: row.accountId, actorUserId: row.actorUserId, payload, messageId });
    return { prompt: payload.text, turnToken: token, messageId, body };
  }

  // Built before the claim: a failure here leaves the row queued, and the
  // daemon retries the claim.
  const body = await bootPromptBody({ ...input, accountId: row.accountId, actorUserId: row.actorUserId, payload, messageId });
  // Too slow to answer before the daemon stops reading (BOOT_CLAIM_ANSWER_BUDGET_MS):
  // take nothing, and the drain sends the prompt now.
  if (Date.now() - startedMs > (input.answerBudgetMs ?? BOOT_CLAIM_ANSWER_BUDGET_MS)) {
    await releaseBootHold(input.sessionId);
    return null;
  }

  const turnToken = randomUUID();
  const taken = await db
    .transaction(async (tx) => {
      const forwarded = {
        status: 'forwarded',
        forwarded_at: new Date().toISOString(),
        forwarded_message_id: messageId,
        boot_turn_token: turnToken,
      };
      const [won] = await tx
        .update(commands)
        .set({
          status: 'succeeded',
          result: sql`${JSON.stringify(forwarded)}::jsonb`,
          payload: sql`${commands.payload} - 'bootClaimUntil'`,
          lockedBy: null,
          lockedUntil: null,
          updatedAt: new Date(),
        })
        .where(and(eq(commands.commandId, row.commandId), eq(commands.status, 'queued'), notHeldSql, bootHoldLive))
        .returning({ commandId: commands.commandId });
      if (!won) return false;
      // The same `delivering` record a CLI prompt's box gets at create
      // (`initialSandboxTurnMetadata`), written now: a box that never claims
      // leaves no record for admission or the reaper to wait on.
      const record = {
        ...initialSandboxTurnMetadata({ token: turnToken, messageId, startedAtMs: Date.now() }),
        source: row.source,
      };
      const [box] = await tx
        .update(sessionSandboxes)
        .set({
          metadata: sql`jsonb_set(
            coalesce(${sessionSandboxes.metadata}, '{}'::jsonb),
            '{activeTurns}',
            CASE WHEN jsonb_typeof(${sessionSandboxes.metadata}->'activeTurns') = 'object'
              THEN ${sessionSandboxes.metadata}->'activeTurns' ELSE '{}'::jsonb END
              || jsonb_build_object(${turnToken}::text, ${JSON.stringify(record)}::jsonb),
            true)`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sessionSandboxes.sandboxId, input.sandboxId),
            eq(sessionSandboxes.sessionId, input.sessionId),
            inArray(sessionSandboxes.status, BOX_RUNNING),
          ),
        )
        .returning({
          sandboxId: sessionSandboxes.sandboxId,
          projectId: sessionSandboxes.projectId,
          accountId: sessionSandboxes.accountId,
        });
      // No running box to record the turn on: undo the claim. The hold stays,
      // and the drain sends the prompt when it ends.
      if (!box) throw new NoRunningBox();
      // The ledger row the proxy writes before it posts a prompt
      // (`beginSandboxTurn`): with it the box's `turn_begin` for this message
      // reads `known_message`, so a begin relay that lands before `turn_accepted`
      // cannot adopt the same message as a second turn.
      await tx.execute(deliveringTurnLedgerRow({ turnToken, messageId, sessionId: input.sessionId, ...box }));
      return true;
    })
    .catch((error) => {
      if (error instanceof NoRunningBox) return false;
      throw error;
    });
  if (!taken) return null;
  // The sidebar's "last activity", as the proxy stamps it for a prompt it forwards.
  void recordSessionActivity({ sessionId: input.sessionId, projectId: input.projectId });
  void recordPromptBootClaim({
    sessionId: input.sessionId,
    projectId: input.projectId,
    idempotencyKey: row.idempotencyKey,
    payload,
    claimedMessageId: messageId,
    queuedAt: row.createdAt,
    claimHandledMs: Date.now() - startedMs,
    source: row.source,
  });
  return { prompt: payload.text, turnToken, messageId, body };
}

/**
 * The `delivering` ledger row of a boot turn, as `beginSandboxTurn` writes one
 * before the proxy posts a prompt. A boot turn otherwise gets its first ledger
 * row at `turn_accepted`, and a `turn_begin` relay that lands first adopts the
 * same message as a second turn (`adoptRuntimeSandboxTurn` reads the ledger).
 * Idempotent per turn token.
 */
export function deliveringTurnLedgerRow(turn: {
  turnToken: string;
  messageId: string;
  sessionId: string;
  sandboxId: string;
  projectId: string;
  accountId: string;
}): SQL {
  return sql`
    INSERT INTO kortix.session_turns
      (turn_token, session_id, sandbox_id, project_id, account_id,
       runtime_session_id, message_id, state, started_at, created_at, updated_at)
    VALUES (${turn.turnToken}, ${turn.sessionId}, ${turn.sandboxId}::uuid, ${turn.projectId}::uuid,
            ${turn.accountId}::uuid, NULL, ${turn.messageId}, 'delivering', now(), now(), now())
    ON CONFLICT (turn_token) DO NOTHING`;
}

/**
 * Give a boot-claimed prompt back to the drain when the box booted without it.
 *
 * The box's claim took the row, but its daemon never admitted the prompt: the
 * answer reached a daemon that had stopped reading (a slow claim, a lost
 * response). That daemon boots with no first turn and claims nothing more until
 * it restarts. Its boot timeline says so: `initial-prompt-delivered` is absent.
 * Then the turn is ended `abandoned` exactly as the reaper ends one that never
 * ran (`abandonSandboxTurn`, a compare-and-set on the `delivering` record, so a
 * `turn_accepted` that landed first wins and nothing is requeued), and the row
 * goes back to the queue (`requeueAbandonedPrompt`) and out through the drain.
 */
export async function recoverUnadmittedBootClaim(sessionId: string, sandboxId: string): Promise<'requeued' | 'none'> {
  const [row] = await db
    .select({ result: commands.result, payload: commands.payload, idempotencyKey: commands.idempotencyKey })
    .from(commands)
    .where(
      and(
        eq(commands.sessionId, sessionId),
        eq(commands.commandType, 'continue_session'),
        eq(commands.status, 'succeeded'),
        forwardedSql,
        sql`${commands.result} ? 'boot_turn_token'`,
      ),
    )
    .limit(1);
  const token = (row?.result as { boot_turn_token?: unknown } | null)?.boot_turn_token;
  const messageId = (row?.payload as { wireMessageId?: unknown } | null)?.wireMessageId;
  if (typeof token !== 'string' || typeof messageId !== 'string') return 'none';
  if (!(await abandonSandboxTurn({ sandboxId }, token))) return 'none';
  const outcome = await requeueAbandonedPrompt({ sessionId, wireMessageId: messageId, turnToken: token, endReason: 'abandoned' });
  if (outcome !== 'requeued') return 'none';
  if (row?.idempotencyKey) kickDrain(row.idempotencyKey);
  return 'requeued';
}

/**
 * End a session's boot hold and send its prompt through the drain now. For a
 * box that cannot take it (a daemon without `prompt_body`) and for a box that
 * reported ready without taking it. A no-op when no held row is left.
 */
export async function releaseBootHold(sessionId: string): Promise<void> {
  const released = await db
    .update(commands)
    .set({
      payload: sql`${commands.payload} - 'bootClaimUntil'`,
      availableAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(commands.sessionId, sessionId),
        eq(commands.commandType, 'continue_session'),
        eq(commands.status, 'queued'),
        sql`${commands.payload} ? 'bootClaimUntil'`,
      ),
    )
    .returning({ idempotencyKey: commands.idempotencyKey });
  for (const { idempotencyKey } of released) if (idempotencyKey) kickDrain(idempotencyKey);
}

function kickDrain(idempotencyKey: string): void {
  // Dynamic: the drain's module graph stays out of the turn-stream route's.
  void import('./drain')
    .then(({ drainSessionLifecycleQueue }) => drainSessionLifecycleQueue({ idempotencyKey }))
    .catch(() => undefined);
}

/**
 * The body `postPrompt` would POST for this row (`continueSession`: the turn's
 * agent, the project's default reasoning effort for a prompt with none), with
 * the proxy's turn-start layers.
 */
async function bootPromptBody(input: {
  sessionId: string;
  projectId: string;
  agentName: string | null;
  accountId: string;
  actorUserId: string;
  payload: QueuedContinueSessionPayload;
  messageId: string;
}): Promise<Record<string, unknown>> {
  const { payload } = input;
  const picks = payload.overrides ?? null;
  const [session] = await db
    .select({
      model: sql<string | null>`${projectSessions.metadata}->>'model'`,
      projectDefaultEffort: sql<string | null>`(SELECT p.metadata->>'default_reasoning_effort' FROM kortix.projects p WHERE p.project_id = ${qualifiedColumn(projectSessions.projectId)})`,
    })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, input.sessionId))
    .limit(1);
  const variant =
    picks?.variant ||
    effortVariantForPrompt({ stored: session?.projectDefaultEffort, modelOverride: picks?.model ?? undefined, sessionModelRef: session?.model });
  const agent = promptAgent(picks?.agent, input.agentName);
  const raw = {
    message_id: input.messageId,
    parts: payload.parts?.length ? payload.parts : [{ type: 'text', text: payload.text }],
    // The proxy drops the legacy `default` sentinel: the runtime runs the manifest's default agent.
    ...(agent && agent !== DEFAULT_AGENT_SENTINEL ? { agent } : {}),
    ...(picks?.model ? { model: `${picks.model.providerID}/${picks.model.modelID}` } : {}),
    ...(variant ? { variant } : {}),
  };
  // A held row is always the first prompt a person composed (`bootClaimHoldEligible`).
  const person = inboxPromptPersonId({ actorUserId: input.actorUserId, payload });
  const author = await promptAuthorName(person);
  // Dynamic, as the session lifecycle's other reach into the proxy.
  const { withTurnStartLayers } = await import('../../sandbox-proxy/forward/turn-start');
  const layered = await withTurnStartLayers(
    {
      record: { projectId: input.projectId, accountId: input.accountId, sessionId: input.sessionId, agentName: input.agentName },
      userId: input.actorUserId,
      sandboxAuthored: false,
      promptAuthor: author,
      memoryPrompter: person,
    },
    new TextEncoder().encode(JSON.stringify(raw)).buffer as ArrayBuffer,
  );
  return layered ? (JSON.parse(new TextDecoder().decode(layered)) as Record<string, unknown>) : raw;
}

/** The box still holds this boot turn as `delivering`: the runtime has not accepted it. */
async function bootTurnStillDelivering(sandboxId: string, token: string): Promise<boolean> {
  const [box] = await db
    .select({ state: sql<string | null>`${sessionSandboxes.metadata}->'activeTurns'->${token}->>'state'` })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.sandboxId, sandboxId), inArray(sessionSandboxes.status, BOX_RUNNING)))
    .limit(1);
  return box?.state === 'delivering';
}
