// Review Center — per-project human-in-the-loop inbox (change requests, tool
// approvals, agent outputs/decisions) surfaced as one reviewable queue.

import { backendApi } from '../../http/api-client';
import type { ArtifactKind } from './artifacts';
import { unwrap } from './shared';

export type ReviewItemKind = 'change' | 'approval' | 'output' | 'decision' | 'batch';
export type ReviewItemStatus =
  | 'needs_you'
  | 'waiting'
  | 'approved'
  | 'changes_requested'
  | 'rejected'
  | 'done'
  | 'dismissed'
  /** A connector approval no one decided before its `expires_at`. Read by id only. */
  | 'expired';
export type ReviewItemRisk = 'none' | 'low' | 'medium' | 'high';
export type ReviewItemSource = 'web' | 'slack' | 'agent';
export type ReviewVerdict = 'approve' | 'reject' | 'changes' | 'answer' | 'dismiss';
export type ReviewSegment = 'needs_you' | 'waiting' | 'done';

/**
 * One thing to review, pinned to an exact version. Without `artifact_id`: a
 * workspace-relative file at a full Git commit. With it: an artifact, where
 * `path` is its folder name and entry (stable across versions) and `ref` the
 * artifact version id (`getArtifact(..., version)`).
 */
export interface ApiReviewFile {
  path: string;
  ref: string;
  artifact_id?: string;
  /** The artifact's title when it was submitted. Absent for a repository file. */
  title?: string;
  /** What the artifact is (slides, sheet, doc, …). Absent for a repository file, and when you cannot open the artifact. */
  kind?: ArtifactKind;
}

/** An artifact named in a submission. The server pins its current version when `version` is omitted. */
export interface ReviewArtifactInput {
  artifact_id: string;
  version?: string;
}

/** A point on this revision. Image coordinates are fractions of the rendered image. */
export interface ApiReviewAnchor {
  path: string;
  ms?: number;
  x?: number;
  y?: number;
  location?: string;
}

export interface ApiReviewWorkEvent {
  id: string;
  revision: number;
  kind: 'submitted' | 'changes' | 'approve' | 'reject' | 'ask' | 'comment' | 'takeover' | 'reassign' | 'assign_agent' | 'escalate';
  at: string;
  actor_id: string;
  previous_reviewer_id?: string;
  reviewer_id?: string;
  /** `assign_agent`: the name of the agent that was asked. */
  reviewer_agent?: string;
  agent_id?: string;
  agent_name?: string;
  feedback?: string;
  anchor?: ApiReviewAnchor;
  delivery?: 'pending' | 'sent' | 'failed';
  files?: ApiReviewFile[];
  next?: string;
}

/** Server-owned history and permissions for one versioned output. */
export interface ApiReviewWork {
  revision: number;
  next: string;
  files: ApiReviewFile[];
  reviewer_id: string;
  /**
   * The agent that looks at this version before the person. `decides`: the
   * reviewer handed it the decision. False: it leaves a note or asks for changes.
   * Absent once it answered.
   */
  agent_reviewer?: { id: string; name: string; decides: boolean };
  can_act?: boolean;
  can_takeover?: boolean;
  /** With `reviewerIds`: the members among them who can take over. */
  eligible_reviewer_ids?: string[];
  /** With `reviewerIds` (also an empty list): the agents that can check this work. */
  eligible_reviewer_agents?: { id: string; name: string }[];
  events: ApiReviewWorkEvent[];
}

export type ReviewWorkSubmission = {
  /** Keep this key on retries. Use a new key for each replacement. */
  key: string;
  next: string;
  files: (ApiReviewFile | ReviewArtifactInput)[];
  reviewer_id?: string;
  /** An agent (its slug) that checks each version before the person decides. */
  reviewer_agent?: string;
} & (
  | { review_item_id?: never; expected_revision?: never }
  | { review_item_id: string; expected_revision: number }
);

export interface ReviewWorkAction {
  /** Required only for reassign. */
  reviewer_id?: string;
  /** Required only for assign_agent: the agent's slug. */
  reviewer_agent?: string;
  /** `resend`: send the latest answer to the agent again, after its delivery failed. */
  verdict: Exclude<ApiReviewWorkEvent['kind'], 'submitted' | 'escalate'> | 'resend';
  feedback?: string;
  revision: number;
  key: string;
  anchor?: ApiReviewAnchor;
}

export interface ApiReviewItem {
  review_item_id: string;
  account_id: string;
  project_id: string;
  origin_session_id: string | null;
  /** The origin session's title. Null when the caller may not open that session. Absent on an older server. */
  origin_session_title?: string | null;
  kind: ReviewItemKind;
  status: ReviewItemStatus;
  risk: ReviewItemRisk;
  source: ReviewItemSource;
  title: string;
  summary: string;
  detail: Record<string, unknown>;
  agent: string;
  created_by: string;
  acted_by: string | null;
  acted_at: string | null;
  feedback: string | null;
  metadata: Record<string, unknown> & { work?: ApiReviewWork };
  created_at: string;
  updated_at: string;
  /** When an adapted connector approval stops being decidable. Null or absent: never. */
  expires_at?: string | null;
  /**
   * Connector-call items only (`call:<execution_id>`): true when this viewer
   * may approve or deny the call — the verdict `resolveApproval` would get.
   * A viewer who may not finds the call with status `waiting`. Absent on
   * native items, change requests, and servers older than KRTX-1724.
   */
  can_resolve?: boolean;
  /**
   * Connector-call items only: who decides the call, for a viewer who may not.
   * `managers` for a session started with an API token or a service account,
   * else `managers_and_launcher`. Null when the server does not know it;
   * absent on servers older than this field.
   */
  resolvers?: 'managers' | 'managers_and_launcher' | null;
  /** The caller put it off for later. `until` null: until they bring it back. Null or absent: not snoozed. */
  snooze?: { until: string | null } | null;
}

/** What one page of `listReviewItems` is filtered to. */
export interface ReviewItemsQuery {
  segment?: ReviewSegment;
  kind?: ReviewItemKind;
  /** Only the items one session raised (`origin_session_id`). */
  sessionId?: string;
  /** Only the items this agent's sessions raised. */
  agent?: string;
  /** Page size: the server's default is 50, and above 200 it answers 400. */
  limit?: number;
}

/** One page of the inbox. Pass `next_cursor` back as `cursor` for the next. */
export interface ReviewItemsPage {
  review_items: ApiReviewItem[];
  /** Null on the last page. Absent on a server older than KRTX-2316, which
   *  returned the whole inbox in one response. */
  next_cursor?: string | null;
  /**
   * Every open change the caller may read that is low risk and ready to merge
   * now, on every page (not only this one). Absent on an older server.
   */
  low_risk_ready_total?: number;
}

/**
 * One page of the project's review inbox: Needs you, then Waiting, then Done,
 * newest first within each. The list is bounded (50 by default): pass
 * `segment` for one list, and walk the rest with `cursor`. A walk is not a
 * snapshot: an item whose status changes between two pages can come back on a
 * later page (in its new segment) or be missed, so key a merged walk by
 * `review_item_id`. For the needs-you counts a badge shows, read
 * `getReviewSummary` instead.
 */
export async function listReviewItems(
  projectId: string,
  params?: ReviewItemsQuery & { cursor?: string },
): Promise<ReviewItemsPage> {
  const q = new URLSearchParams();
  if (params?.segment) q.set('segment', params.segment);
  if (params?.kind) q.set('kind', params.kind);
  if (params?.sessionId) q.set('session_id', params.sessionId);
  if (params?.agent) q.set('agent', params.agent);
  if (params?.limit != null) q.set('limit', String(params.limit));
  if (params?.cursor) q.set('cursor', params.cursor);
  const qs = q.toString();
  return unwrap(
    await backendApi.get<ReviewItemsPage>(
      `/workspaces/${projectId}/review/items${qs ? `?${qs}` : ''}`,
      // Background poll — keep failures with the query consumer, not the console.
      { showErrors: false },
    ),
  );
}

/** How many review items wait on the caller (`needs_you`), in total and by
 *  originating session. An item with no session counts in the total only. */
export interface ReviewSummary {
  needs_you_total: number;
  needs_you_by_session: Record<string, number>;
  /** How many items the Waiting and Done segments hold. Absent from an older server. */
  segment_totals?: { waiting: number; done: number };
}

/**
 * The needs-you counts (`GET /projects/:id/review/summary`), counted on the
 * server. A badge or a per-session indicator reads this; it never needs the
 * list. A connector call the caller may not resolve counts nowhere: it waits
 * on someone else.
 */
export async function getReviewSummary(projectId: string) {
  return unwrap(
    await backendApi.get<ReviewSummary>(`/workspaces/${projectId}/review/summary`, {
      // Background poll — keep failures with the query consumer, not the console.
      showErrors: false,
    }),
  );
}

export async function getReviewItem(
  projectId: string,
  reviewItemId: string,
  options?: { reviewerIds: string[] },
) {
  const query = options ? '?reviewer_ids=' + encodeURIComponent(options.reviewerIds.join(',')) : '';
  return unwrap(
    await backendApi.get<{ review_item: ApiReviewItem }>(
      `/workspaces/${projectId}/review/items/${reviewItemId}${query}`,
    ),
  );
}

export async function submitReviewItem(
  projectId: string,
  input: {
    kind: 'output' | 'decision' | 'batch';
    title: string;
    summary?: string;
    risk?: ReviewItemRisk;
    detail?: Record<string, unknown>;
    agent?: string;
    session_id?: string;
    work?: ReviewWorkSubmission;
  },
) {
  return unwrap(await backendApi.post<ApiReviewItem>(`/workspaces/${projectId}/review/items`, input));
}

export async function actReviewItem(
  projectId: string,
  reviewItemId: string,
  input: { verdict: ReviewVerdict; feedback?: string; revision?: never; key?: never; anchor?: never } | ReviewWorkAction,
) {
  return unwrap(
    await backendApi.post<ApiReviewItem>(
      `/workspaces/${projectId}/review/items/${reviewItemId}/act`,
      input,
    ),
  );
}

/**
 * Put an output or a decision off for later, for the caller only: it waits instead of
 * needing them. `until`: a future ISO time at most a year ahead, or null for
 * no end. A new version ends it.
 */
export async function snoozeReviewItem(projectId: string, reviewItemId: string, until: string | null) {
  return unwrap(
    await backendApi.put<ApiReviewItem>(`/workspaces/${projectId}/review/items/${reviewItemId}/snooze`, { until }),
  );
}

/** Bring an item the caller snoozed back to Needs you. */
export async function unsnoozeReviewItem(projectId: string, reviewItemId: string) {
  return unwrap(
    await backendApi.delete<ApiReviewItem>(`/workspaces/${projectId}/review/items/${reviewItemId}/snooze`),
  );
}

export async function bulkActReviewItems(
  projectId: string,
  input: { ids: string[]; verdict: ReviewVerdict },
) {
  return unwrap(
    await backendApi.post<{
      updated: number;
      review_items: ApiReviewItem[];
      /** One entry per requested id, in request order. Native ids and
       *  `call:<execution_id>` ids are decided; a refusal carries `code`.
       *  Absent from an API older than this field. */
      results?: Array<{
        id: string;
        ok: boolean;
        code?:
          | 'expired'
          | 'already_resolved'
          | 'preview_unavailable'
          | 'forbidden'
          | 'not_found'
          | 'not_bulk_actionable';
      }>;
    }>(
      `/workspaces/${projectId}/review/bulk`,
      input,
    ),
  );
}
