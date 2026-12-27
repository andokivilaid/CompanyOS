/**
 * Reply to the agent from Review (review v2 C5).
 *
 * A person writes to the agent that opened a change request: a question
 * (`ask`) or a request to change it (`changes`), optionally with notes pinned
 * on its outputs (anchors: a page, a slide, a sheet cell, a line). The reply is
 * ONE prompt in the change's origin session, enqueued through the same inbox
 * queue `POST /sessions/:id/prompts` uses (`enqueueReleasingHold` +
 * `enqueueContinueSessionCommand` + the targeted drain), as the person, with
 * the same `client_message_id` idempotency key (`prompt:<session>:<id>`): a
 * retry with the same id answers the same prompt and records nothing twice.
 *
 * `changes` also records the request exactly like the existing Ask for
 * changes (`metadata.requested_changes`), with its pinned notes. Every reply
 * appends `metadata.replies[] = { at, by, mode, chars, anchors, head_sha }`
 * (the newest 50) for the activity line.
 */
import { randomUUID } from 'node:crypto';
import { changeRequests, projectSessions } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { checkBillingAdmission } from '../billing/services/billing-gate';
import { db } from '../shared/db';
import { claudeSubscriptionRequiredBody, missingClaudeSubscription, promptModelRef } from './claude-subscription/gate';
import { recordRequestedChange, type RequestedChange } from './change-requests';
import { promptModelOverride } from './lib/prompt-model';
import { sessionIsTombstoned } from './lib/session-visibility';
import {
  drainSessionLifecycleQueue,
  enqueueContinueSessionCommand,
  enqueueReleasingHold,
  inboxSendState,
} from './session-lifecycle';
import { mintWireMessageId } from './wire-message-id';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

export type ReplyMode = 'ask' | 'changes';

export interface ReplyAnchor {
  path: string;
  page?: number;
  slide?: number;
  sheet?: string;
  cell?: string;
  line?: number;
  note: string;
}

export interface ReplyInput {
  mode: ReplyMode;
  text: string;
  anchors: ReplyAnchor[];
  clientMessageId: string | null;
}

export const REPLY_TEXT_MAX = 4000;
export const REPLY_ANCHORS_MAX = 20;
export const REPLY_NOTE_MAX = 500;
export const REPLY_PATH_MAX = 500;
export const REPLY_SHEET_MAX = 100;
export const REPLIES_KEPT = 50;
export const CR_REPLY_INVALID = 'CR_REPLY_INVALID';
export const CR_NO_SESSION = 'CR_NO_SESSION';

const CELL = /^[A-Za-z]{1,3}[0-9]{1,7}$/;

const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1_000_000;

function parseAnchor(raw: unknown, index: number): ReplyAnchor | string {
  const where = `anchors[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return `${where} must be an object`;
  const a = raw as Record<string, unknown>;
  if (typeof a.path !== 'string' || !a.path.trim()) return `${where}.path is required`;
  const path = a.path.trim();
  if (path.length > REPLY_PATH_MAX) return `${where}.path is longer than ${REPLY_PATH_MAX} characters`;
  if (typeof a.note !== 'string' || !a.note.trim()) return `${where}.note is required`;
  const note = a.note.trim();
  if (note.length > REPLY_NOTE_MAX) return `${where}.note has ${note.length} characters; the limit is ${REPLY_NOTE_MAX}`;
  const anchor: ReplyAnchor = { path, note };
  for (const key of ['page', 'slide', 'line'] as const) {
    if (a[key] === undefined || a[key] === null) continue;
    if (!positiveInt(a[key])) return `${where}.${key} must be a whole number from 1`;
    anchor[key] = a[key];
  }
  if (a.sheet !== undefined && a.sheet !== null) {
    if (typeof a.sheet !== 'string' || !a.sheet.trim() || a.sheet.trim().length > REPLY_SHEET_MAX) {
      return `${where}.sheet must be a name of 1 to ${REPLY_SHEET_MAX} characters`;
    }
    anchor.sheet = a.sheet.trim();
  }
  if (a.cell !== undefined && a.cell !== null) {
    if (typeof a.cell !== 'string' || !CELL.test(a.cell.trim())) return `${where}.cell must be a cell name such as B4`;
    anchor.cell = a.cell.trim().toUpperCase();
  }
  return anchor;
}

/** Validate a reply body. Pure. */
export function parseReplyInput(body: Record<string, unknown>): { ok: true; input: ReplyInput } | { ok: false; error: string } {
  if (body.mode !== 'ask' && body.mode !== 'changes') return { ok: false, error: '`mode` must be "ask" or "changes"' };
  if (typeof body.text !== 'string' || !body.text.trim()) return { ok: false, error: '`text` is required' };
  const text = body.text.trim();
  if (text.length > REPLY_TEXT_MAX) return { ok: false, error: `\`text\` has ${text.length} characters; the limit is ${REPLY_TEXT_MAX}` };
  const anchors: ReplyAnchor[] = [];
  if (body.anchors !== undefined && body.anchors !== null) {
    if (!Array.isArray(body.anchors)) return { ok: false, error: '`anchors` must be an array' };
    if (body.anchors.length > REPLY_ANCHORS_MAX) {
      return { ok: false, error: `\`anchors\` has ${body.anchors.length} notes; the limit is ${REPLY_ANCHORS_MAX}` };
    }
    for (const [index, raw] of body.anchors.entries()) {
      const anchor = parseAnchor(raw, index);
      if (typeof anchor === 'string') return { ok: false, error: anchor };
      anchors.push(anchor);
    }
  }
  let clientMessageId: string | null = null;
  if (body.client_message_id !== undefined && body.client_message_id !== null) {
    if (typeof body.client_message_id !== 'string' || !body.client_message_id.trim() || body.client_message_id.trim().length > 128) {
      return { ok: false, error: '`client_message_id` must be 1 to 128 characters' };
    }
    clientMessageId = body.client_message_id.trim();
  }
  return { ok: true, input: { mode: body.mode, text, anchors, clientMessageId } };
}

/** Where one anchor points, in words: `report.pdf, page 3`. Pure. */
export function anchorPlace(anchor: ReplyAnchor): string {
  const parts = [anchor.path];
  if (anchor.page) parts.push(`page ${anchor.page}`);
  if (anchor.slide) parts.push(`slide ${anchor.slide}`);
  if (anchor.sheet) parts.push(`sheet ${anchor.sheet}`);
  if (anchor.cell) parts.push(`cell ${anchor.cell}`);
  if (anchor.line) parts.push(`line ${anchor.line}`);
  return parts.join(', ');
}

const MODE_LINE: Record<ReplyMode, string> = {
  ask: 'Mode: question. Answer it in this session. Do not change the files unless the person asks you to.',
  changes:
    'Mode: changes requested. Revise the change on its branch and push again; the change request updates by itself. Reply here with what you changed.',
};

/**
 * The prompt the agent reads: a header (change number, head, mode), the
 * anchors as a list, then the person's text. Pure.
 */
export function formatReplyPrompt(cr: { number: number; title: string; headCommitSha: string | null }, input: Pick<ReplyInput, 'mode' | 'text' | 'anchors'>): string {
  const head = cr.headCommitSha ? cr.headCommitSha.slice(0, 12) : 'unknown';
  const lines = [`[Review] Reply on change request #${cr.number} ("${cr.title}"), head ${head}.`, MODE_LINE[input.mode]];
  if (input.anchors.length > 0) {
    lines.push('', 'Notes on the outputs:');
    for (const anchor of input.anchors) lines.push(`- ${anchorPlace(anchor)}: ${anchor.note}`);
  }
  lines.push('', input.text);
  return lines.join('\n');
}

export type ReplyOutcome =
  | { ok: true; body: { sent: true; session_id: string; prompt_id: string; deduped: boolean } }
  | { ok: false; status: 402 | 409; body: Record<string, unknown> };

/** The session a reply goes to, or null when the change has none it can reach. */
async function replyTarget(cr: ChangeRequestRow) {
  if (!cr.originSessionId) return null;
  const [session] = await db
    .select({
      sessionId: projectSessions.sessionId,
      projectId: projectSessions.projectId,
      accountId: projectSessions.accountId,
      status: projectSessions.status,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, cr.originSessionId))
    .limit(1);
  if (!session || session.projectId !== cr.projectId || sessionIsTombstoned(session)) return null;
  return session;
}

/** One `metadata.replies` entry. `head_sha` is the head the person replied on. Pure. */
export function replyRecord(cr: Pick<ChangeRequestRow, 'headCommitSha'>, userId: string, input: Pick<ReplyInput, 'mode' | 'text' | 'anchors'>, at: string) {
  return { at, by: userId, mode: input.mode, chars: input.text.length, anchors: input.anchors, head_sha: cr.headCommitSha };
}

/** The `requested_changes` entry a `changes` reply records: its pinned notes ride along when it has any. Pure. */
export function requestedChangeEntry(userId: string, input: Pick<ReplyInput, 'text' | 'anchors'>, at: string): RequestedChange {
  return { text: input.text, by: userId, at, ...(input.anchors.length > 0 ? { anchors: input.anchors } : {}) };
}

/** Append one {@link replyRecord} to `metadata.replies`, keeping the newest {@link REPLIES_KEPT}. */
async function recordReply(crId: string, entry: ReturnType<typeof replyRecord>) {
  const base = sql`(case when jsonb_typeof(${changeRequests.metadata}) = 'object' then ${changeRequests.metadata} else '{}'::jsonb end)`;
  const list = sql`((case when jsonb_typeof(${changeRequests.metadata}->'replies') = 'array' then ${changeRequests.metadata}->'replies' else '[]'::jsonb end) || jsonb_build_array(${JSON.stringify(entry)}::jsonb))`;
  await db
    .update(changeRequests)
    .set({
      metadata: sql`${base} || jsonb_build_object('replies', (select coalesce(jsonb_agg(e order by i), '[]'::jsonb) from jsonb_array_elements(${list}) with ordinality as t(e, i) where i > jsonb_array_length(${list}) - ${REPLIES_KEPT}))`,
    })
    .where(eq(changeRequests.crId, crId));
}

/**
 * Send one reply as the person `userId` (the route has checked the person,
 * the permission and that they may read the change). Pure of HTTP.
 */
export async function sendChangeRequestReply(args: {
  userId: string;
  accountId: string;
  cr: ChangeRequestRow;
  input: ReplyInput;
}): Promise<ReplyOutcome> {
  const { userId, accountId, cr, input } = args;
  if (input.mode === 'changes' && cr.status !== 'open') {
    return { ok: false, status: 409, body: { error: `Cannot ask for changes on a ${cr.status} change request`, code: 'CR_NOT_OPEN', status: cr.status } };
  }
  const session = await replyTarget(cr);
  if (!session) {
    return { ok: false, status: 409, body: { error: 'This change has no session to reply to.', code: CR_NO_SESSION } };
  }
  const sessionMeta = (session.metadata ?? {}) as Record<string, unknown>;
  const model = promptModelOverride(null, sessionMeta);
  const missing = await missingClaudeSubscription({
    accountId,
    projectId: cr.projectId,
    sessionId: session.sessionId,
    userId,
    model: promptModelRef(model) ?? (typeof sessionMeta.model === 'string' ? sessionMeta.model : null),
  });
  if (missing) return { ok: false, status: 409, body: claudeSubscriptionRequiredBody(missing) };
  const billing = await checkBillingAdmission(accountId);
  if (!billing.ok) return { ok: false, status: 402, body: { error: billing.message, message: billing.message, code: billing.reason } };

  const clientMessageId = input.clientMessageId ?? `review-reply-${randomUUID()}`;
  const idempotencyKey = `prompt:${session.sessionId}:${clientMessageId}`;
  const text = formatReplyPrompt(cr, input);
  const sendState = inboxSendState(session.sessionId).catch(() => ({ held: false, pending: true }));
  const enqueued = await enqueueReleasingHold(
    session.sessionId,
    (hold) =>
      enqueueContinueSessionCommand({
        source: 'ui',
        projectId: cr.projectId,
        accountId: session.accountId,
        sessionId: session.sessionId,
        actorUserId: userId,
        bindTurnIdentity: true,
        text,
        idempotencyKey,
        clientMessageId,
        wireMessageId: mintWireMessageId({ nowMs: Date.now() }).id,
        remintOnDelivery: true,
        placement: 'transcript',
        delivery: 'steer',
        parts: [{ type: 'text', text }],
        overrides: { agent: null, model, variant: null, directory: null },
        ...hold,
      }),
    undefined,
    sendState.then((state) => state.held),
  );

  if (!enqueued.deduped) {
    const at = new Date().toISOString();
    if (input.mode === 'changes') {
      await recordRequestedChange(cr.crId, cr.projectId, requestedChangeEntry(userId, input, at));
    }
    await recordReply(cr.crId, replyRecord(cr, userId, input, at));
    void drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => undefined);
  }
  return {
    ok: true,
    body: { sent: true, session_id: session.sessionId, prompt_id: enqueued.row.commandId, deduped: enqueued.deduped },
  };
}

