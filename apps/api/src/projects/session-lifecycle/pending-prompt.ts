/**
 * `pending_prompt` → durable inbox row, at session create.
 *
 * The first prompt of a new session used to travel client-side: the producer
 * stashed it in sessionStorage, navigated, and the workbench replayed it once
 * the runtime answered — a 19-25s window (measured boot) in which a closed
 * tab, a crash, or a navigation lost the message silently. The server already
 * received the text at create time (`create.pending_prompt`); this makes it a
 * durable `session_lifecycle_commands` row in the SAME transaction as the
 * session row, so the wake-then-deliver machinery runs it even if the tab
 * closes before the page ever mounts.
 *
 * The stored metadata keeps ONLY the picks (`agent`, `model`, `variant`,
 * `attachment_names`): a pre-deploy web bundle replays `pending_prompt.text`
 * client-side, and stripping the text is what makes old-web + new-API safe
 * from a double send. New web seeds its model/agent stores from the picks and
 * POSTs nothing.
 */

import { isClaudeAgentModelRef } from '@kortix/api-contract/claude-agent';
import { buildContinueSessionCommandValues } from './store';
import type { UploadRejectionCode } from '../../shared/upload-type-policy';
import { flattenPromptText, sanitizeInboxPromptParts } from './prompt-parts';
import { inboxPromptPersonId } from '../lib/prompt-author';
import { mintWireMessageId } from '../wire-message-id';
import type { SessionInvocationSource } from './types';


/**
 * The inbox key of the prompt a session create carries. Only the create names
 * a row with it: a prompt POST whose client id is `pending-first` gets the same
 * key and dedupes into that row.
 */
export function pendingFirstPromptIdempotencyKey(sessionId: string): string {
  return `prompt:${sessionId}:pending-first`;
}

const pendingFirstPromptClientId = (sessionId: string) => `pending:${sessionId}`;

export interface PendingPromptConversion {
  /** Insert values for `session_lifecycle_commands`, or null when the prompt
   *  has no content (metadata-only hand-off — picks still stored). */
  rowValues: ReturnType<typeof buildContinueSessionCommandValues> | null;
  /** What `metadata.pending_prompt` stores instead of the full hand-off. */
  metadataPicks: Record<string, unknown>;
  /** A part-level refusal (size cap, malformed list). The caller maps it to a
   *  400 rather than silently dropping an attachment. */
  error: string | null;
  /** Set when the upload type policy refused a file: the caller answers 415 with it. */
  code?: UploadRejectionCode;
}

export function convertPendingPromptToInboxRow(input: {
  pendingPrompt: Record<string, unknown>;
  projectId: string;
  accountId: string;
  sessionId: string;
  actorUserId: string | null;
  source?: SessionInvocationSource;
  /** The session whose agent created this one (see `authorSessionId`). */
  authorSessionId?: string | null;
  /** Post it without a turn: a conversation with people starts with it. */
  noReply?: boolean;
  nowMs?: number;
  /** Hold the row for the box's boot claim until then (`bootClaimHoldEligible`). */
  bootClaimUntil?: Date;
}): PendingPromptConversion {
  const { pendingPrompt } = input;
  const { text: _text, parts: _parts, ...metadataPicks } = pendingPrompt;
  const text = typeof pendingPrompt.text === 'string' ? pendingPrompt.text.trim() : '';
  const rawParts = Array.isArray(pendingPrompt.parts) ? pendingPrompt.parts : [];
  const effectiveRaw = rawParts.length > 0 ? rawParts : text ? [{ type: 'text', text }] : [];
  if (effectiveRaw.length === 0) {
    return { rowValues: null, metadataPicks, error: null };
  }
  const sanitized = sanitizeInboxPromptParts(effectiveRaw);
  if ('error' in sanitized) return { rowValues: null, metadataPicks, error: sanitized.error, ...(sanitized.code ? { code: sanitized.code } : {}) };

  const model = pendingPrompt.model as { providerID?: unknown; modelID?: unknown } | null;
  const overrides = {
    agent: typeof pendingPrompt.agent === 'string' ? pendingPrompt.agent : null,
    model:
      model && typeof model.providerID === 'string' && typeof model.modelID === 'string'
        ? { providerID: model.providerID, modelID: model.modelID }
        : null,
    variant: typeof pendingPrompt.variant === 'string' ? pendingPrompt.variant : null,
    directory: typeof pendingPrompt.directory === 'string' ? pendingPrompt.directory : null,
  };

  const rowValues = buildContinueSessionCommandValues({
    source: input.source ?? 'ui',
    projectId: input.projectId,
    accountId: input.accountId,
    sessionId: input.sessionId,
    actorUserId: input.actorUserId,
    text: flattenPromptText(sanitized.parts),
    // One first prompt per session, and a create-retry dedupes into it.
    idempotencyKey: pendingFirstPromptIdempotencyKey(input.sessionId),
    clientMessageId: pendingFirstPromptClientId(input.sessionId),
    // Minted with no transcript to place against — the drain re-mints it
    // against the live root before delivering, same as the localStorage
    // migration's rows.
    wireMessageId: mintWireMessageId({ nowMs: input.nowMs ?? Date.now() }).id,
    remintOnDelivery: true,
    parts: sanitized.parts,
    overrides,
    authorSessionId: input.authorSessionId ?? null,
    ...(input.noReply ? { noReply: true } : {}),
    ...(input.bootClaimUntil ? { bootClaimUntil: input.bootClaimUntil } : {}),
  });
  return { rowValues, metadataPicks, error: null };
}

/**
 * The person who composed `row` as the first prompt of the session they
 * created, else null. It carries no turn bind, so its sender is read here. An
 * agent's prompt to its own session has none either: only the create writes
 * this key together with this client id.
 */
export function firstPromptPersonId(row: { sessionId: string | null; idempotencyKey: string | null; actorUserId: string | null; payload: unknown }): string | null {
  const { sessionId, idempotencyKey } = row;
  const payload = (row.payload ?? {}) as { clientMessageId?: unknown };
  if (!sessionId || idempotencyKey !== pendingFirstPromptIdempotencyKey(sessionId) || payload.clientMessageId !== pendingFirstPromptClientId(sessionId)) return null;
  return inboxPromptPersonId(row);
}

/**
 * How long a composer's first prompt waits for its box's boot claim
 * (`boot-claim.ts`) before the drain sends it as before. A box claims at
 * kortixd start, ~2 s after the create; a cold API task, up to ~10 s.
 */
export const BOOT_CLAIM_WINDOW_MS = 20_000;

/**
 * Can the box's boot claim deliver this first prompt exactly as the drain
 * would? Only then is the row held for it. The boot path has no proxy
 * pre-prompt step: no agent switch, no model-catalog repair, no Claude
 * subscription gate, no attachment upload and no channel rules. So: text parts
 * only, the agent and model the box boots with, a person's own create, a
 * session in no space, not a fork, and a turn (not `noReply`).
 */
export function bootClaimHoldEligible(input: {
  rowValues: PendingPromptConversion['rowValues'];
  agentName: string;
  /** The session's `provider/model` pin, or null. */
  sessionModel: string | null;
  spaceId: string | null;
  forked: boolean;
  callerSessionId: string | null;
}): boolean {
  const payload = input.rowValues?.payload as
    | { parts?: Array<{ type?: unknown }>; overrides?: PromptOverridesPicks | null; noReply?: unknown }
    | undefined;
  if (!payload || payload.noReply === true) return false;
  if (input.spaceId || input.forked || input.callerSessionId) return false;
  if (!payload.parts?.length || payload.parts.some((part) => part.type !== 'text')) return false;
  if (isClaudeAgentModelRef(input.sessionModel)) return false;
  const picks = payload.overrides ?? null;
  if (picks?.directory) return false;
  if (picks?.agent && picks.agent !== input.agentName) return false;
  if (picks?.model && `${picks.model.providerID}/${picks.model.modelID}` !== input.sessionModel) return false;
  return true;
}

interface PromptOverridesPicks {
  agent?: string | null;
  model?: { providerID: string; modelID: string } | null;
  directory?: string | null;
}
