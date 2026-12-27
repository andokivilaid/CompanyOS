// Review Center — the review item view model.
//
// `listReviewItems` returns `ApiReviewItem` rows whose `detail` is polymorphic
// jsonb. It arrives in three shapes: the rich payload a native agent submission
// carries, the thin payload the Change Request adapter produces
// (`{cr_id, base_ref, head_ref, description}`), and the thin payload the
// connector approval adapter produces (`{execution_id, action_path, args_preview}`).
// `mapApiReviewItem` turns every row into a `ReviewItem` with a complete,
// defaulted detail for its kind, so a host never reads a missing array.
//
// Adapted rows carry a namespaced id (`cr:<id>`, `call:<id>`). The native
// `/act` endpoint rejects them; `reviewItemTarget` names the flow that owns the
// verdict.
//
// No copy lives here. Button labels, avatars and age text belong to the host.

import type {
  ApiReviewItem,
  ApiReviewWork,
  ReviewItemRisk,
  ReviewItemSource,
  ReviewItemStatus,
  ReviewSegment,
  ReviewVerdict,
} from './review';
import type { ChangeRequestReplyAnchor } from './change-requests';

/** One recorded "please change this" note, delivered back to the change's agent. */
export interface ReviewRequestedChange {
  text: string;
  by?: string;
  at?: string;
  /** The notes the person pinned on the outputs with the request. Absent on a request without any. */
  anchors?: ChangeRequestReplyAnchor[];
}

/** `kind: 'change'` — a Change Request. */
export interface ReviewChangeDetail {
  /** The Change Request id. Present for an adapted row; it keys the diff. */
  crId?: string;
  number?: number;
  whatChanged: string[];
  impact: string;
  verification: { label: string; tone: 'success' | 'warning' | 'neutral' | 'info' }[];
  previewUrl?: string;
  conflicts?: string[];
  /** `mapApiReviewItem` always sets it. Optional for a hand-built item. */
  requestedChanges?: ReviewRequestedChange[];
  /**
   * Why the server rated the change above low risk, strongest first: a reason
   * code, how many files carry it and up to three of them. Absent until the
   * server has rated the change.
   */
  riskReasons?: { code: string; count: number; paths: string[] }[];
  /** True when the change merges cleanly now. Absent until rated. */
  ready?: boolean;
  /** Why it cannot merge now (`conflict`, `nothing_to_merge`); null when it can. */
  blocked?: { code: string; count: number } | null;
  /** The kinds of file the change leaves, for Review's Output filter. Absent until rated. */
  fileKinds?: ('pdf' | 'doc' | 'sheet' | 'slides' | 'web' | 'image' | 'video' | 'code' | 'config' | 'other')[];
  /** Files and changed lines the merge lands. Absent until rated. */
  filesChanged?: number;
  linesChanged?: number;
  /** The result in one sentence, as the agent reported it. Absent for an older change. */
  outcomeSummary?: string;
  /** What the agent reports it checked. Absent when it reported nothing. */
  checked?: string[];
  /** When the merge was reverted. Absent while the merge stands. */
  revertedAt?: string;
  mergeMode?: string;
  autoMergeAgent?: string;
  /** Choices the agent offers, in order; at most one recommended. Absent when it offered none. */
  options?: { label: string; recommended: boolean }[];
  /**
   * A person's risk level for the current head; the item's `risk` already
   * shows it. `computedRisk` is Kortix's own rating. Absent when none, or
   * after the next push.
   */
  riskOverride?: { level: ReviewItemRisk; byName?: string; at?: string; note?: string; computedRisk?: ReviewItemRisk };
  /** People's replies to the agent from Review, oldest first. */
  replies?: { at: string; mode: 'ask' | 'changes' }[];
  /** Why a person dismissed it (closed changes only). */
  dismissal?: { reason?: string; note?: string; at?: string };
  advanced: {
    headRef: string;
    baseRef: string;
    headSha: string;
    baseSha: string;
    additions: number;
    deletions: number;
    files: {
      path: string;
      status: 'added' | 'modified' | 'deleted';
      additions: number;
      deletions: number;
    }[];
    mergeMode: string;
  };
}

export type ReviewApprovalActionIcon = 'email' | 'charge' | 'command' | 'data' | 'generic';

/** One connector call that waits for a go-ahead. */
export interface ReviewApprovalAction {
  id: string;
  title: string;
  connector: string;
  /** The connector's display name ("GitHub"), when the API sends it. `connector`
   *  is the slug from the action path. */
  connectorName?: string;
  action: string;
  consequence: string;
  risk: ReviewItemRisk;
  icon: ReviewApprovalActionIcon;
  argsPreview: { key: string; value: string }[];
  /** The exact `connector.action` path of an adapted connector call. */
  actionPath?: string;
  /** The redacted argument record of an adapted connector call. */
  rawArgsPreview?: Record<string, unknown>;
  reviewComplete?: boolean;
  /** False when this viewer may not see connector arguments at all. */
  previewAuthorized?: boolean;
  /** False when this viewer may not approve or deny the call: today only a
   *  project manager or the session's launcher may (KRTX-1724). A host shows
   *  the decision only when this is not false. */
  canResolve?: boolean;
  /** Who decides the call, for a viewer whose `canResolve` is false:
   *  `managers` only, or `managers_and_launcher`. Absent when unknown. */
  resolvers?: 'managers' | 'managers_and_launcher';
  /** The agent's own description of the call's effect. Unverified: the
   *  arguments remain the evidence. */
  approvalContext?: string;
  /** Content Kortix read from the provider for a call whose arguments only
   *  name a target (a draft id → the draft), redacted. Absent when none. */
  resolvedPreview?: Record<string, unknown>;
  /** `unavailable` when Kortix could not read that content. */
  resolvedError?: string;
  connectorRisk?: string | null;
  policySource: string;
  decided?: 'approved' | 'denied';
  /** ISO timestamp after which the call can no longer be decided. Absent: never. */
  expiresAt?: string;
}

/** `kind: 'approval'` — one or more actions that need a go-ahead. */
export interface ReviewApprovalDetail {
  actions: ReviewApprovalAction[];
}

/** `kind: 'output'` — an artifact the agent submits for feedback. */
export interface ReviewOutputDetail {
  work?: ApiReviewWork;
  artifactKind: 'page' | 'document' | 'api_result' | 'image' | 'data';
  artifactLabel: string;
  previewUrl?: string;
  preview?: string;
  files?: { path: string; note?: string }[];
  note: string;
}

export interface ReviewDecisionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

/** `kind: 'decision'` — the agent is blocked on a human choice. */
export interface ReviewDecisionDetail {
  question: string;
  context?: string;
  options: ReviewDecisionOption[];
}

export interface ReviewBatchChild {
  id: string;
  title: string;
  status: 'done' | 'needs_review';
}

/** `kind: 'batch'` — a roll-up of finished work for one sign-off. */
export interface ReviewBatchDetail {
  note: string;
  children: ReviewBatchChild[];
}

interface ReviewItemBase {
  id: string;
  title: string;
  summary: string;
  risk: ReviewItemRisk;
  status: ReviewItemStatus;
  source: ReviewItemSource;
  /** The originating agent's label. `'Agent'` when the row has none. */
  agent: string;
  /** ISO timestamp. */
  createdAt: string;
  /** The user id of the person whose work it came from. */
  createdBy?: string;
  /** The session the item came from, when known. */
  sessionId?: string;
  /** ISO timestamp after which a connector approval can no longer be decided. */
  expiresAt?: string;
  /** The viewer put it off for later. `until` null: until they bring it back. */
  snooze?: { until: string | null } | null;
}

/** One thing a human needs to look at or decide on, discriminated by `kind`. */
export type ReviewItem =
  | (ReviewItemBase & { kind: 'change'; detail: ReviewChangeDetail })
  | (ReviewItemBase & { kind: 'approval'; detail: ReviewApprovalDetail })
  | (ReviewItemBase & { kind: 'output'; detail: ReviewOutputDetail })
  | (ReviewItemBase & { kind: 'decision'; detail: ReviewDecisionDetail })
  | (ReviewItemBase & { kind: 'batch'; detail: ReviewBatchDetail });

export interface MapApiReviewItemOptions {
  /** Session id → display label. Names the originating session of an approval. */
  sessionLabels?: Record<string, string>;
}

/** Which flow owns the verdict on a review item id. */
export type ReviewItemTarget =
  | { type: 'review_item'; reviewItemId: string }
  | { type: 'change_request'; changeRequestId: string }
  | { type: 'connector_call'; executionId: string };

const CHANGE_REQUEST_ID_PREFIX = 'cr:';
const CONNECTOR_CALL_ID_PREFIX = 'call:';

/**
 * Resolve the flow that owns the verdict on `id`. `cr:<id>` is a Change Request
 * (merge, close, request changes). `call:<id>` is a connector call
 * (`resolveApproval`). Every other id is a native row (`actReviewItem`).
 */
export function reviewItemTarget(id: string): ReviewItemTarget {
  if (id.startsWith(CHANGE_REQUEST_ID_PREFIX) && id.length > CHANGE_REQUEST_ID_PREFIX.length) {
    return { type: 'change_request', changeRequestId: id.slice(CHANGE_REQUEST_ID_PREFIX.length) };
  }
  if (id.startsWith(CONNECTOR_CALL_ID_PREFIX) && id.length > CONNECTOR_CALL_ID_PREFIX.length) {
    return { type: 'connector_call', executionId: id.slice(CONNECTOR_CALL_ID_PREFIX.length) };
  }
  return { type: 'review_item', reviewItemId: id };
}

/** The inbox segment a status belongs to. */
export function reviewSegmentForStatus(status: ReviewItemStatus): ReviewSegment {
  if (status === 'needs_you') return 'needs_you';
  if (status === 'waiting') return 'waiting';
  return 'done';
}

/** Item count per inbox segment. */
export function countReviewItemsBySegment(
  items: Iterable<{ status: ReviewItemStatus }>,
): Record<ReviewSegment, number> {
  const counts: Record<ReviewSegment, number> = { needs_you: 0, waiting: 0, done: 0 };
  for (const item of items) counts[reviewSegmentForStatus(item.status)] += 1;
  return counts;
}

/**
 * The `/act` verdict that produces a terminal status. `needs_you` and `waiting`
 * have none.
 */
export function reviewVerdictForStatus(status: ReviewItemStatus): ReviewVerdict | null {
  switch (status) {
    case 'approved':
      return 'approve';
    case 'rejected':
      return 'reject';
    case 'changes_requested':
      return 'changes';
    case 'done':
      return 'answer';
    case 'dismissed':
      return 'dismiss';
    default:
      return null;
  }
}

/** Title-case a dotted or underscored slug: `send_email` → `Send Email`. */
function titleCase(slug: string): string {
  return slug
    .split(/[._-]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * A display label for a connector tool path: `gmail.send_email` →
 * `(Gmail) Send Email`. The connector is the first segment.
 */
export function humanizeReviewActionPath(path: string): string {
  const dot = path.indexOf('.');
  if (dot <= 0) return titleCase(path);
  return `(${titleCase(path.slice(0, dot))}) ${titleCase(path.slice(dot + 1))}`;
}

function splitActionPath(path: string): { connector: string; action: string } {
  const dot = path.indexOf('.');
  return dot > 0
    ? { connector: path.slice(0, dot), action: path.slice(dot + 1) }
    : { connector: path, action: '' };
}

type AnyRecord = Record<string, unknown>;

const asRecord = (value: unknown): AnyRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;
const asArray = <T>(value: unknown): T[] | undefined =>
  Array.isArray(value) ? (value as T[]) : undefined;
const asNumber = (value: unknown): number => (typeof value === 'number' ? value : 0);
const nonEmptyLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The server's risk rating of a change request, when it has one. */
function riskFacts(detail: AnyRecord): Partial<ReviewChangeDetail> {
  const reasons = asArray<AnyRecord>(detail.risk_reasons);
  if (!reasons) return {};
  const blocked = detail.blocked === null ? null : asRecord(detail.blocked);
  return {
    riskReasons: reasons.map((reason) => ({
      code: asString(reason.code) ?? 'unknown',
      count: asNumber(reason.count),
      paths: asArray<string>(reason.paths) ?? [],
    })),
    ready: detail.ready === true,
    blocked: blocked && asString(blocked.code) ? { code: asString(blocked.code)!, count: asNumber(blocked.count) } : null,
    filesChanged: asNumber(detail.files_changed),
    linesChanged: asNumber(detail.lines_changed),
    fileKinds: (asArray<unknown>(detail.file_kinds) ?? []).filter(isFileKind),
  };
}

const FILE_KINDS: readonly string[] = ['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other'];
function isFileKind(value: unknown): value is NonNullable<ReviewChangeDetail['fileKinds']>[number] {
  return typeof value === 'string' && FILE_KINDS.includes(value);
}

const wholeNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;

/** One pinned note, or null when it has no path or no note. Bad optional fields are dropped. */
function requestedAnchorOf(value: unknown): ChangeRequestReplyAnchor | null {
  const raw = asRecord(value);
  const path = asString(raw.path);
  const note = asString(raw.note);
  if (!path || !note) return null;
  const anchor: ChangeRequestReplyAnchor = { path, note };
  for (const key of ['page', 'slide', 'line'] as const) {
    const n = wholeNumber(raw[key]);
    if (n !== undefined) anchor[key] = n;
  }
  if (asString(raw.sheet)) anchor.sheet = asString(raw.sheet);
  if (asString(raw.cell)) anchor.cell = asString(raw.cell);
  return anchor;
}

/** `requested_changes` with each entry's pinned notes kept; an entry without any stays as it was. */
function requestedChangesOf(value: unknown): ReviewRequestedChange[] {
  return (asArray<ReviewRequestedChange>(value) ?? []).map((entry) => {
    const raw = asRecord(entry);
    if (!Array.isArray(raw.anchors)) return entry;
    const anchors = raw.anchors.map(requestedAnchorOf).filter((a): a is ChangeRequestReplyAnchor => a !== null);
    const rest = { ...entry };
    delete rest.anchors;
    return anchors.length > 0 ? { ...rest, anchors } : rest;
  });
}

const RISKS: readonly string[] = ['low', 'medium', 'high'];
const asRisk = (value: unknown): ReviewItemRisk | undefined =>
  typeof value === 'string' && RISKS.includes(value) ? (value as ReviewItemRisk) : undefined;

/** Choices, a person's risk level, replies and the dismissal reason. Absent keys stay absent. */
function reviewV2Facts(detail: AnyRecord): Partial<ReviewChangeDetail> {
  const facts: Partial<ReviewChangeDetail> = {};
  const options = (asArray<AnyRecord>(detail.options) ?? [])
    .map(asRecord)
    .filter((option) => asString(option.label))
    .map((option) => ({ label: asString(option.label)!, recommended: option.recommended === true }));
  if (options.length > 0) facts.options = options;
  const override = asRecord(detail.risk_override);
  const level = asRisk(override.level);
  if (level) {
    facts.riskOverride = {
      level,
      ...(asString(override.by_name) ? { byName: asString(override.by_name) } : {}),
      ...(asString(override.at) ? { at: asString(override.at) } : {}),
      ...(asString(override.note) ? { note: asString(override.note) } : {}),
      ...(asRisk(detail.computed_risk) ? { computedRisk: asRisk(detail.computed_risk) } : {}),
    };
  }
  const replies = (asArray<AnyRecord>(detail.replies) ?? [])
    .map(asRecord)
    .filter((reply) => asString(reply.at))
    .map((reply) => ({ at: asString(reply.at)!, mode: reply.mode === 'changes' ? ('changes' as const) : ('ask' as const) }));
  if (replies.length > 0) facts.replies = replies;
  const dismissal = asRecord(detail.dismissal);
  if (asString(dismissal.reason) || asString(dismissal.note)) {
    facts.dismissal = {
      ...(asString(dismissal.reason) ? { reason: asString(dismissal.reason) } : {}),
      ...(asString(dismissal.note) ? { note: asString(dismissal.note) } : {}),
      ...(asString(dismissal.at) ? { at: asString(dismissal.at) } : {}),
    };
  }
  return facts;
}

function changeDetail(detail: AnyRecord, row: ApiReviewItem): ReviewChangeDetail {
  const advanced = asRecord(detail.advanced);
  // A structured `whatChanged` wins over the free-form description, which is
  // plain text with one bullet per line.
  const description = asString(detail.description);
  const whatChanged =
    asArray<string>(detail.what_changed) ??
    asArray<string>(detail.whatChanged) ??
    (description ? nonEmptyLines(description) : row.summary ? [row.summary] : []);
  return {
    crId: asString(detail.cr_id),
    number: typeof detail.number === 'number' ? detail.number : undefined,
    whatChanged,
    impact: asString(detail.impact) ?? '',
    verification: asArray<ReviewChangeDetail['verification'][number]>(detail.verification) ?? [],
    previewUrl: asString(detail.previewUrl) ?? asString(detail.preview_url),
    conflicts: asArray<string>(detail.conflicts),
    requestedChanges: requestedChangesOf(detail.requested_changes),
    ...riskFacts(detail),
    outcomeSummary: asString(detail.outcome_summary),
    checked: asArray<string>(detail.checked),
    revertedAt: asString(detail.reverted_at),
    mergeMode: asString(detail.merge_mode),
    autoMergeAgent: asString(asRecord(detail.auto_merge).agent),
    ...reviewV2Facts(detail),
    advanced: {
      headRef: asString(advanced.headRef) ?? asString(detail.head_ref) ?? '',
      baseRef: asString(advanced.baseRef) ?? asString(detail.base_ref) ?? '',
      headSha:
        asString(advanced.headSha) ??
        asString(detail.head_sha) ??
        asString(detail.head_commit_sha) ??
        '',
      baseSha: asString(advanced.baseSha) ?? asString(detail.base_sha) ?? '',
      additions: asNumber(advanced.additions),
      deletions: asNumber(advanced.deletions),
      files: asArray<ReviewChangeDetail['advanced']['files'][number]>(advanced.files) ?? [],
      mergeMode: asString(advanced.mergeMode) ?? 'merge',
    },
  };
}

function approvalDetail(detail: AnyRecord, row: ApiReviewItem): ReviewApprovalDetail {
  const given = asArray<AnyRecord>(detail.actions);
  if (given) {
    return {
      actions: given.map((action, index) => ({
        id: asString(action.id) ?? `${row.review_item_id}-${index}`,
        title: asString(action.title) ?? 'Action',
        connector: asString(action.connector) ?? '',
        action: asString(action.action) ?? '',
        consequence: asString(action.consequence) ?? '',
        risk: (asString(action.risk) as ReviewItemRisk | undefined) ?? row.risk,
        icon: (asString(action.icon) as ReviewApprovalActionIcon | undefined) ?? 'generic',
        argsPreview: asArray<ReviewApprovalAction['argsPreview'][number]>(action.argsPreview) ?? [],
        policySource: asString(action.policySource) ?? 'Requires approval',
        decided:
          action.decided === 'approved' || action.decided === 'denied' ? action.decided : undefined,
      })),
    };
  }
  // Connector approval adapter: one action built from the call descriptor.
  // `connector_id` is an opaque UUID, so the connector name comes from the path.
  const path = asString(detail.action_path) ?? '';
  const { connector, action } = splitActionPath(path);
  const rawArgsPreview = asRecord(detail.args_preview);
  const hasArgsPreview = Object.keys(rawArgsPreview).length > 0;
  return {
    actions: [
      {
        id: asString(detail.execution_id) ?? row.review_item_id,
        title: path ? humanizeReviewActionPath(path) : row.title || 'Run action',
        connector,
        connectorName: asString(detail.connector_name),
        action,
        consequence: 'Runs against the real connector once you approve',
        risk: row.risk,
        icon: 'generic',
        argsPreview: Object.entries(rawArgsPreview).map(([key, value]) => ({
          key,
          value:
            value === '[redacted]'
              ? 'Hidden credential'
              : typeof value === 'string'
                ? value
                : JSON.stringify(value, null, 2),
        })),
        actionPath: path,
        rawArgsPreview: hasArgsPreview ? rawArgsPreview : undefined,
        reviewComplete: detail.args_preview_complete === true,
        // The API omits `args_preview` for a viewer without argument visibility.
        // That is indistinguishable from "the row recorded none" without this flag.
        previewAuthorized: detail.args_preview_authorized !== false,
        // A server older than `can_resolve` decided the argument verdict by the
        // same rule, so it stands in.
        canResolve:
          typeof row.can_resolve === 'boolean'
            ? row.can_resolve
            : detail.args_preview_authorized !== false,
        ...(row.resolvers ? { resolvers: row.resolvers } : {}),
        approvalContext: asString(detail.approval_context),
        ...(Object.keys(asRecord(detail.resolved_preview)).length > 0
          ? { resolvedPreview: asRecord(detail.resolved_preview) }
          : {}),
        ...(asString(detail.resolved_error) ? { resolvedError: asString(detail.resolved_error) } : {}),
        connectorRisk: asString(detail.risk) ?? null,
        policySource: 'Requires approval',
        expiresAt: asString(row.expires_at),
      },
    ],
  };
}

/** A file path an output names: under the session's drives or workspace, with an extension. */
const OUTPUT_FILE_PATH = /^\/(drives|workspace)\/.+\.[A-Za-z0-9]+$/;

/** `claimLedger` or `claim_ledger` → `Claim ledger`. */
function keyLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// `kortix review submit --detail` takes any JSON object, so an agent names its
// files in keys of its own (`artifact`, `claimLedger: "/drives/…/ledger.json"`).
// The deliverable comes first, then `files`, then every other path-valued key.
function outputFiles(detail: AnyRecord): ReviewOutputDetail['files'] {
  const files: NonNullable<ReviewOutputDetail['files']> = [];
  const add = (value: unknown, label?: string) => {
    const entry = asRecord(value);
    const path = typeof value === 'string' ? value : asString(entry.path);
    if (!path || files.some((f) => f.path === path)) return;
    const note = asString(entry.note) ?? label;
    files.push(note ? { path, note } : { path });
  };
  for (const value of [
    detail.artifact,
    ...(asArray<unknown>(detail.artifacts) ?? []),
    ...(asArray<unknown>(detail.files) ?? []),
  ]) {
    add(value);
  }
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value === 'string' && OUTPUT_FILE_PATH.test(value)) add(value, keyLabel(key));
  }
  return files.length > 0 ? files : undefined;
}

function outputDetail(detail: AnyRecord, row: ApiReviewItem): ReviewOutputDetail {
  return {
    artifactKind:
      (asString(detail.artifactKind) as ReviewOutputDetail['artifactKind'] | undefined) ??
      'document',
    artifactLabel: asString(detail.artifactLabel) ?? 'Output',
    previewUrl: asString(detail.previewUrl) ?? asString(detail.preview_url),
    preview: asString(detail.preview) ?? asString(detail.description),
    ...(row.metadata?.work ? { work: row.metadata.work } : {}),
    files: outputFiles(detail),
    note: asString(detail.note) ?? row.summary ?? '',
  };
}

function decisionDetail(detail: AnyRecord, row: ApiReviewItem): ReviewDecisionDetail {
  return {
    question: asString(detail.question) ?? row.title ?? '',
    context: asString(detail.context),
    options: asArray<ReviewDecisionOption>(detail.options) ?? [],
  };
}

function batchDetail(detail: AnyRecord, row: ApiReviewItem): ReviewBatchDetail {
  return {
    note: asString(detail.note) ?? row.summary ?? '',
    children: asArray<ReviewBatchChild>(detail.children) ?? [],
  };
}

function normalizeDetail(row: ApiReviewItem): ReviewItem['detail'] {
  const detail = asRecord(row.detail);
  switch (row.kind) {
    case 'change':
      return changeDetail(detail, row);
    case 'approval':
      return approvalDetail(detail, row);
    case 'output':
      return outputDetail(detail, row);
    case 'decision':
      return decisionDetail(detail, row);
    case 'batch':
      return batchDetail(detail, row);
  }
}

// A Change Request's API summary embeds the head branch. A session branch is an
// opaque UUID, so the inbox line drops it: "#2 → main".
function changeSummary(detail: AnyRecord, fallback: string): string {
  const number = typeof detail.number === 'number' ? detail.number : undefined;
  const base = asString(detail.base_ref);
  if (number != null && base) return `#${number} → ${base}`;
  return fallback;
}

/** Map one `listReviewItems` row into a `ReviewItem` with a complete detail. */
export function mapApiReviewItem(
  row: ApiReviewItem,
  options: MapApiReviewItemOptions = {},
): ReviewItem {
  const detail = asRecord(row.detail);
  const sessionId = row.origin_session_id ?? undefined;
  const sessionLabel = sessionId ? options.sessionLabels?.[sessionId] : undefined;
  // An approval's title arrives as the raw tool path (`Approve: gmail.send_email`).
  // The display label replaces it, and the summary names the originating session.
  const actionPath = row.kind === 'approval' ? asString(detail.action_path) : undefined;
  const summary =
    row.kind === 'change'
      ? changeSummary(detail, row.summary)
      : row.kind === 'approval'
        ? (sessionLabel ?? (sessionId ? 'From a running session' : row.summary))
        : row.summary;
  return {
    id: row.review_item_id,
    kind: row.kind,
    title: actionPath ? humanizeReviewActionPath(actionPath) : row.title,
    summary,
    risk: row.risk,
    status: row.status,
    source: row.source,
    agent: row.agent || 'Agent',
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    createdAt: row.created_at,
    sessionId,
    expiresAt: asString(row.expires_at),
    ...(row.snooze ? { snooze: row.snooze } : {}),
    // The kind ↔ detail correlation cannot be proven across the switch.
    detail: normalizeDetail(row),
  } as ReviewItem;
}
