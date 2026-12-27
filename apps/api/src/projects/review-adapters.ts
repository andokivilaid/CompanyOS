/**
 * Review Center adapters — fold sources that keep their own source-of-truth
 * tables (Change Requests now; connector/tunnel approvals next) into the inbox
 * read model as `ReviewItem`s. Adapted items carry a namespaced id (`cr:<id>`)
 * so the act endpoint can route a verdict back to the right source.
 *
 * This pass adapts Change Requests for VISIBILITY (read-only in the inbox); the
 * act dispatch (merge/close) routes through the existing CR flow.
 */

import type { changeRequests, connectorCalls, connectorHeldCalls } from '@kortix/db';
import { APPROVAL_RERUN_WINDOW_MS } from '../connectors/approval-expiry';
import { isPlainRecord } from '../connectors/args-preview';
import type { serializeReviewItem } from './review-items';
import type { ApprovalResolvers } from './lib/approval-authority';
import { autoMergeRecordOf } from './change-requests';
import { storedRiskOf } from './change-request-risk';
import { validRiskOverride } from './change-request-risk-override';

type ReviewItemDTO = ReturnType<typeof serializeReviewItem>;
type ChangeRequestRow = typeof changeRequests.$inferSelect;
type ConnectorCallRow = typeof connectorCalls.$inferSelect;
/** The run of an approved held call (connectors/held-call-run.ts). */
export type HeldRun = Pick<typeof connectorHeldCalls.$inferSelect, 'state' | 'finishedAt' | 'outcome'>;

export const CR_ID_PREFIX = 'cr:';
export const CALL_ID_PREFIX = 'call:';

/** Source prefixes used by adapted (non-native) review items. */
export function adapterSourceForId(id: string): 'cr' | 'call' | null {
  if (id.startsWith(CR_ID_PREFIX)) return 'cr';
  if (id.startsWith(CALL_ID_PREFIX)) return 'call';
  return null;
}

/** True if the id belongs to an adapted (source-of-truth-elsewhere) item. */
export function isAdaptedId(id: string): boolean {
  return adapterSourceForId(id) !== null;
}

const CALL_RISK: Record<'read' | 'write' | 'destructive', ReviewItemDTO['risk']> = {
  read: 'low',
  write: 'medium',
  destructive: 'high',
};
/** The rated risk of a connector call: an unrated one reads as medium. */
export const callRisk = (risk: ConnectorCallRow['risk']): ReviewItemDTO['risk'] => (risk ? CALL_RISK[risk] : 'medium');

/**
 * A pending-approval connector tool call, presented as an `approval` review item.
 * (Only `pending_approval` executions are adapted; the rest are terminal audit.)
 *
 * `canResolve` is the caller's verdict from the resolve route's rule
 * (`mayResolveApproval`). It decides three things for that caller: whether the
 * arguments are shown, `can_resolve`, and the status. A caller who may resolve
 * finds the call under Needs you; anyone else finds it under Waiting, because
 * the decision is someone else's (KRTX-1724). Absent means false (fail closed).
 * `resolvers` names who decides (`approvalResolvers`); null when unknown.
 */
export function connectorCallToReviewItem(
  ex: ConnectorCallRow & { connectorName?: string | null },
  options: { canResolve?: boolean; resolvers?: ApprovalResolvers } = {},
): ReviewItemDTO & {
  can_resolve: boolean;
  resolvers: ApprovalResolvers | null;
  expires_at: string | null;
} {
  const includeArgsPreview = options.canResolve === true;
  const summary =
    ex.resultSummary && typeof ex.resultSummary === 'object' && !Array.isArray(ex.resultSummary)
      ? ex.resultSummary
      : {};
  const argsPreview =
    summary.args_preview &&
    typeof summary.args_preview === 'object' &&
    !Array.isArray(summary.args_preview)
      ? summary.args_preview
      : null;
  return {
    review_item_id: `${CALL_ID_PREFIX}${ex.executionId}`,
    account_id: ex.accountId,
    project_id: ex.projectId,
    origin_session_id: ex.sessionId ?? null,
    kind: 'approval',
    status: includeArgsPreview ? 'needs_you' : 'waiting',
    can_resolve: includeArgsPreview,
    resolvers: options.resolvers ?? null,
    risk: callRisk(ex.risk),
    source: 'agent',
    title: `Approve: ${ex.actionPath}`,
    summary: `${ex.actionPath} · awaiting approval`,
    detail: {
      execution_id: ex.executionId,
      action_path: ex.actionPath,
      connector_id: ex.connectorId,
      // The display name ("GitHub"); the slug in `action_path` is not a name.
      ...(ex.connectorName ? { connector_name: ex.connectorName } : {}),
      request_digest: ex.requestDigest,
      risk: ex.risk,
      ...(includeArgsPreview ? { args_preview: argsPreview } : {}),
      // Same gate as the args: the agent's description can quote the payload.
      ...(includeArgsPreview && typeof summary.approval_context === 'string'
        ? { approval_context: summary.approval_context }
        : {}),
      // Content Kortix read from the provider (approval-enrichers.ts): the
      // same gate as the args, because it is the payload.
      ...(includeArgsPreview && isPlainRecord(summary.resolved_preview)
        ? { resolved_preview: summary.resolved_preview }
        : {}),
      ...(includeArgsPreview && typeof summary.resolved_error === 'string'
        ? { resolved_error: summary.resolved_error }
        : {}),
      args_preview_complete: includeArgsPreview && summary.args_preview_complete === true,
      args_preview_authorized: includeArgsPreview,
    },
    agent: '',
    created_by: ex.actingUserId ?? '',
    acted_by: ex.approvedBy ?? null,
    acted_at: null,
    feedback: null,
    metadata: { source: 'connector_call' },
    created_at: ex.createdAt.toISOString(),
    updated_at: ex.createdAt.toISOString(),
    /** When the approval stops being decidable; null = never. */
    expires_at: ex.expiresAt?.toISOString() ?? null,
  };
}

/**
 * A decided approval gate (approved or denied by a human), as the by-id read
 * shows it: the decision and one `next_step` sentence. A gate that held its
 * input (status `approved`) adds `run`: Kortix runs the call, the caller reads
 * the outcome. A gate without one (status `ok`) adds whether a repeated call
 * used the approval and the deadline to repeat it. Null for a row that is not
 * a decided gate (still pending, expired, or a real run with no approver).
 */
export function decidedCallState(ex: ConnectorCallRow, now: Date, run?: HeldRun | null) {
  if (!ex.approvedBy || !ex.resolvedAt) return null;
  if (ex.status === 'approved') return heldCallState(ex, ex.approvedBy, ex.resolvedAt, run ?? null);
  if (ex.status !== 'ok' && ex.status !== 'denied') return null;
  const summary = isPlainRecord(ex.resultSummary) ? ex.resultSummary : {};
  // Gates approved before `decision` was written read it from the status.
  const decision =
    summary.decision === 'approve' || summary.decision === 'deny'
      ? summary.decision
      : ex.status === 'ok'
        ? 'approve'
        : 'deny';
  const decidedAt = ex.resolvedAt.toISOString();
  const decided = { decision, decided_by: ex.approvedBy, decided_at: decidedAt };
  if (decision === 'deny') {
    const note =
      typeof summary.decision_note === 'string' && summary.decision_note
        ? ` Message from the approver: ${summary.decision_note}`
        : '';
    return {
      status: 'rejected' as const,
      summary: `${ex.actionPath} · denied`,
      detail: { ...decided, next_step: `Denied at ${decidedAt}.${note}` },
    };
  }
  const usedAt = typeof summary.consumed_at === 'string' ? summary.consumed_at : null;
  const rerunBy = new Date(ex.resolvedAt.getTime() + APPROVAL_RERUN_WINDOW_MS);
  const rerunByIso = rerunBy.toISOString();
  const nextStep = usedAt
    ? `Approved at ${decidedAt}. A repeated call claimed the approval at ${usedAt}. If the content changed after approval, that call asked for a new approval instead of running.`
    : now < rerunBy
      ? `Approved at ${decidedAt}. The call has not run. Repeat the exact same call (same arguments and account) before ${rerunByIso}, and it runs once.`
      : `Approved at ${decidedAt}, but the call was not repeated before ${rerunByIso} and did not run. Repeat it to ask for a new approval.`;
  return {
    status: 'approved' as const,
    summary: `${ex.actionPath} · approved`,
    detail: { ...decided, approval_used_at: usedAt, rerun_by: rerunByIso, next_step: nextStep },
  };
}

/**
 * The outcome fields a reader of the item sees. The item is readable beyond
 * the session (a manager in full view), so a call with a session keeps only
 * the status fields: the session's resume carries the output and the error
 * text. A sessionless caller has no other read: it keeps `output_preview`
 * and `message`. No reader sees the connected account.
 */
function visibleOutcome(ex: ConnectorCallRow, outcome: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!outcome) return null;
  const keys = ex.sessionId
    ? ['status', 'reason', 'upstream_status', 'new_execution_id']
    : ['status', 'reason', 'upstream_status', 'new_execution_id', 'output_preview', 'message'];
  return Object.fromEntries(keys.filter((k) => k in outcome).map((k) => [k, outcome[k]]));
}

/** An approved gate that held its input: what its run did, or that it runs. */
function heldCallState(ex: ConnectorCallRow, decidedBy: string, resolvedAt: Date, run: HeldRun | null) {
  const decidedAt = resolvedAt.toISOString();
  const outcome = visibleOutcome(ex, isPlainRecord(run?.outcome) ? run.outcome : null);
  const finishedAt = run?.finishedAt?.toISOString() ?? null;
  const state = run?.state ?? 'queued';
  const text = (key: string) => (typeof outcome?.[key] === 'string' ? (outcome[key] as string) : null);
  const approved = `Approved at ${decidedAt}.`;
  // A call with a session hides `message`: name the failure from the fields it keeps.
  const upstream = typeof outcome?.upstream_status === 'number' ? `upstream ${outcome.upstream_status}` : null;
  const failure = ex.sessionId
    ? ` (${text('reason') ?? upstream ?? 'unknown error'})`
    : `: ${text('message') ?? 'unknown error'}`;
  const nextStep =
    state === 'ok'
      ? `${approved} The call ran once at ${finishedAt} and succeeded. Do not repeat it.`
      : state === 'error'
        ? `${approved} The call ran at ${finishedAt}, but failed${failure}. Check its effect before you repeat it.`
        : state === 'unknown'
          ? `${approved} The call may have run: Kortix lost track of it. Check its effect before you repeat it.`
          : state === 'refused'
            ? text('reason') === 'content_changed'
              ? `${approved} The call did not run: the content changed after approval. A new approval ${text('new_execution_id') ?? ''} waits for a human. Do not repeat the call.`
              : `${approved} The call did not run: ${text('message') ?? text('reason') ?? 'refused'}. Repeat the call to ask for approval again.`
            : state === 'dispatched'
              ? `${approved} The call is running. Do not repeat it. Read this item again for the outcome.`
              : `${approved} Kortix runs the call once. Do not repeat it. Read this item again for the outcome.`;
  return {
    status: 'approved' as const,
    summary: `${ex.actionPath} · approved`,
    detail: {
      decision: 'approve' as const,
      decided_by: decidedBy,
      decided_at: decidedAt,
      // The held input never leaves its row. See `visibleOutcome` for the outcome fields.
      run: { state, finished_at: finishedAt, outcome },
      next_step: nextStep,
    },
  };
}

/**
 * The inbox status each Change Request status shows as. An OPEN change is
 * always reviewable (you can read the diff + ship or ask for more changes).
 * Requested changes are shown as history — not a terminal state, so the item
 * never gets stuck waiting. The paged inbox and the summary filter CRs in SQL
 * by this table, so it is the one place the mapping lives.
 */
export const CR_REVIEW_STATUS: Record<ChangeRequestRow['status'], ReviewItemDTO['status']> = {
  open: 'needs_you',
  merged: 'approved',
  closed: 'rejected',
};

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** The value when it is an http or https URL: the client renders it as a link. */
function httpUrl(value: unknown): string | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  try {
    const { protocol } = new URL(text);
    return protocol === 'http:' || protocol === 'https:' ? text : null;
  } catch {
    return null;
  }
}

function stringLines(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const lines = value.filter((line): line is string => typeof line === 'string' && line.trim() !== '');
  return lines.length > 0 ? lines : null;
}

/**
 * The agent's report (`metadata.outcome`, change-request-outcome.ts) as the
 * item detail shows it. Absent keys stay absent, so an old row reads as before.
 */
export function crOutcomeDetail(meta: Record<string, unknown>): Record<string, unknown> {
  const outcome = isPlainRecord(meta.outcome) ? meta.outcome : null;
  if (!outcome) return {};
  const summary = nonEmptyString(outcome.summary);
  const changed = stringLines(outcome.changed);
  const checked = stringLines(outcome.checked);
  const previewUrl = httpUrl(outcome.preview_url);
  return {
    ...(summary ? { outcome_summary: summary } : {}),
    ...(changed ? { what_changed: changed } : {}),
    ...(checked ? { checked } : {}),
    ...(previewUrl ? { preview_url: previewUrl } : {}),
  };
}

// Only the merge record can attribute an automatic merge. A held check
// followed by a manual merge carries no automatic attribution.
function crHistoryDetail(cr: ChangeRequestRow): Record<string, unknown> {
  if (cr.status !== 'merged') return {};
  const auto = autoMergeRecordOf(cr);
  return {
    ...(cr.revertCommitSha && cr.revertedAt ? { reverted_at: cr.revertedAt.toISOString() } : {}),
    ...(auto?.status === 'merged' ? {
      merge_mode: 'auto',
      auto_merge: { status: auto.status, agent: auto.agent, checked_at: auto.checked_at },
    } : {}),
  };
}

/** The agent's choices (`metadata.outcome.options`, C6), each with `recommended` set. */
function crOptionsDetail(meta: Record<string, unknown>): Record<string, unknown> {
  const outcome = isPlainRecord(meta.outcome) ? meta.outcome : null;
  if (!outcome || !Array.isArray(outcome.options)) return {};
  const options = outcome.options
    .filter((option): option is Record<string, unknown> => isPlainRecord(option) && nonEmptyString(option.label) !== null)
    .slice(0, 3)
    .map((option) => ({ label: option.label as string, recommended: option.recommended === true }));
  return options.length > 0 ? { options } : {};
}

/**
 * What people did on the change in review v2: replies to the agent (C5,
 * `metadata.replies`), the dismissal reason (C7, `metadata.dismissal`, on a
 * closed change only).
 */
function crPeopleDetail(cr: ChangeRequestRow, meta: Record<string, unknown>): Record<string, unknown> {
  const replies = Array.isArray(meta.replies)
    ? meta.replies
        .filter((reply): reply is Record<string, unknown> => isPlainRecord(reply) && nonEmptyString(reply.at) !== null)
        .map((reply) => ({ at: reply.at as string, by: nonEmptyString(reply.by), mode: reply.mode === 'changes' ? 'changes' : 'ask' }))
    : [];
  const dismissal = cr.status === 'closed' && isPlainRecord(meta.dismissal) ? meta.dismissal : null;
  const reason = nonEmptyString(dismissal?.reason);
  return {
    ...(replies.length > 0 ? { replies } : {}),
    ...(dismissal && (reason || nonEmptyString(dismissal.note))
      ? { dismissal: { reason, note: nonEmptyString(dismissal.note), by: nonEmptyString(dismissal.by), at: nonEmptyString(dismissal.at) } }
      : {}),
  };
}

/** The level a change request shows: a person's level for its head (open only), else the stored rating, else medium. */
export function changeRequestRisk(cr: Pick<ChangeRequestRow, 'status' | 'headCommitSha' | 'metadata'>): ReviewItemDTO['risk'] {
  const override = cr.status === 'open' ? validRiskOverride(cr.metadata, cr.headCommitSha) : null;
  return override?.level ?? storedRiskOf(cr.metadata, null)?.level ?? 'medium';
}

const SUMMARY_MAX = 300;

/** The first sentence line of a Markdown description, without its marks. Headings, code, tables and comments are skipped. */
function firstPlainLine(markdown: string | null): string | null {
  let fenced = false;
  for (const raw of (markdown ?? '').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) fenced = !fenced;
    if (fenced || !line || /^(#|```|<|\||!\[|[-*_]{3,}$)/.test(line)) continue;
    const text = line
      .replace(/^(?:[-*+]|\d+\.|>)\s+(?:\[[ x]\]\s+)?/i, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (text) return text;
  }
  return null;
}

/** What the change does, in plain words: the agent's own summary, else its description, else how much it touches. Branch names stay in `detail`. */
export function changeRequestSummary(cr: Pick<ChangeRequestRow, 'description' | 'metadata'>): string {
  const outcome = crOutcomeDetail(isPlainRecord(cr.metadata) ? cr.metadata : {}).outcome_summary as string | undefined;
  const said = outcome ?? firstPlainLine(cr.description);
  if (said) return said.length <= SUMMARY_MAX ? said : `${said.slice(0, SUMMARY_MAX - 1).trimEnd()}…`;
  const files = storedRiskOf(cr.metadata, null)?.files_changed;
  if (typeof files !== 'number' || files < 1) return 'A change to this workspace';
  return files === 1 ? 'Changes 1 file' : `Changes ${files} files`;
}

/** A Change Request, presented as a `change` review item. */
export function changeRequestToReviewItem(cr: ChangeRequestRow): ReviewItemDTO {
  const meta = isPlainRecord(cr.metadata) ? cr.metadata : {};
  const rc = meta.requested_changes;
  const requested = (Array.isArray(rc) ? rc : []) as Array<{ text?: string }>;
  const lastFeedback = requested.length > 0 ? (requested[requested.length - 1].text ?? null) : null;
  const status = CR_REVIEW_STATUS[cr.status] ?? 'needs_you';
  // An open change shows its latest rating even while a new one is computed
  // (the row must not jump); a closed or merged one shows the rating it had.
  const risk = storedRiskOf(cr.metadata, null);
  // A person's level for this head (C9) wins over the computed one until the next push.
  const override = cr.status === 'open' ? validRiskOverride(meta, cr.headCommitSha) : null;
  return {
    review_item_id: `${CR_ID_PREFIX}${cr.crId}`,
    account_id: cr.accountId,
    project_id: cr.projectId,
    origin_session_id: cr.originSessionId,
    kind: 'change',
    status,
    // The stored rating (change-request-risk.ts). Until the first one is
    // computed the change reads as medium: never low on no evidence.
    risk: changeRequestRisk(cr),
    source: 'web',
    title: cr.title,
    summary: changeRequestSummary(cr),
    detail: {
      cr_id: cr.crId,
      number: cr.number,
      base_ref: cr.baseRef,
      head_ref: cr.headRef,
      description: cr.description,
      requested_changes: requested,
      ...(risk
        ? {
            risk_reasons: risk.reasons,
            ready: risk.ready,
            blocked: risk.blocked,
            files_changed: risk.files_changed,
            lines_changed: risk.lines_changed,
            risk_head_sha: risk.head_sha,
            file_kinds: risk.file_kinds ?? [],
          }
        : {}),
      ...crOutcomeDetail(meta),
      ...crOptionsDetail(meta),
      ...crHistoryDetail(cr),
      ...crPeopleDetail(cr, meta),
      ...(override
        ? {
            risk_override: { level: override.level, by: override.by, by_name: override.by_name, at: override.at, note: override.note },
            computed_risk: risk?.level ?? null,
          }
        : {}),
    },
    agent: '',
    created_by: cr.createdBy,
    acted_by: cr.mergedBy ?? cr.closedBy ?? null,
    acted_at: (cr.mergedAt ?? cr.closedAt)?.toISOString() ?? null,
    feedback: lastFeedback,
    metadata: { source: 'change_request' },
    created_at: cr.createdAt.toISOString(),
    updated_at: cr.updatedAt.toISOString(),
  };
}
