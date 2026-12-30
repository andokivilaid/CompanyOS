/**
 * Needs you: store rows as items (pure). The ids, titles and links of one
 * source, with no read and no access rule (stores.ts reads and filters).
 */
import type { SessionAsk } from '../session-asks';
import { grantRequestTitle, type GrantRequestNames, type GrantRequestRow } from '../grant-requests';
import { NEEDS_YOU_HREF, NEEDS_YOU_ID, type SourceItem, approvalTitle, isoOf, itemDetail, itemTitle } from './map';

/** The paths of a permission ask, when it names more than one (the title names the first). */
export function patternsText(patterns: unknown): string | null {
  const list = Array.isArray(patterns) ? patterns.filter((p): p is string => typeof p === 'string' && p !== '*') : [];
  return list.length > 1 ? list.join(', ') : null;
}

/**
 * One open session ask as a Needs you item. A question, permission or access
 * ask links to its surface session, which shows it. A connector approval is
 * `call:<execution_id>`, the id Review gives the same call. It links to Review
 * when the caller may read Review (`reviewRead`), else to the session that made
 * the call: its approval control reads the calls of that session only, so a
 * child task's call never links to its surface. `readOpenAsks` keeps only the
 * approvals the caller may decide there.
 */
export function openAskItem(ask: SessionAsk, reviewRead = true): SourceItem {
  const base = {
    session_id: ask.session_id,
    surface_session_id: ask.surface_session_id,
    created_at: isoOf(ask.asked_at),
    resolved_at: null,
    href: NEEDS_YOU_HREF.session(ask.surface_session_id),
    answer_session_id: ask.surface_session_id,
  };
  switch (ask.kind) {
    case 'question':
      return { ...base, id: NEEDS_YOU_ID.ask('question', rowIdOf(ask.id)), kind: 'question', title: itemTitle(ask.title, 'The agent asks you a question'), detail: null };
    case 'permission':
      return { ...base, id: NEEDS_YOU_ID.ask('permission', rowIdOf(ask.id)), kind: 'permission', title: itemTitle(ask.title, `Run ${ask.permission.tool}`), detail: itemDetail(patternsText(ask.permission.patterns)) };
    case 'access':
      return { ...base, id: NEEDS_YOU_ID.ask('access', rowIdOf(ask.id)), kind: 'access', title: itemTitle(ask.title, 'A colleague needs access'), detail: null };
    case 'grant':
      return { ...base, id: NEEDS_YOU_ID.ask('grant', rowIdOf(ask.id)), kind: 'grant', title: itemTitle(ask.title, 'Access requested'), detail: itemDetail(ask.grant.reason ?? '') };
    case 'approval': {
      const { answer_session_id: _surface, ...rest } = base;
      const call = { ...rest, id: NEEDS_YOU_ID.call(ask.request_id), kind: 'approval' as const, title: approvalTitle(ask.approval.action), detail: null };
      if (reviewRead) return { ...call, href: NEEDS_YOU_HREF.review(call.id) };
      return { ...call, href: NEEDS_YOU_HREF.session(ask.session_id), answer_session_id: ask.session_id };
    }
  }
}

/** An access request no session carries: Review is where a person decides it. */
export function sessionlessGrantItem(row: GrantRequestRow, names?: GrantRequestNames): SourceItem {
  return {
    id: NEEDS_YOU_ID.ask('grant', row.id),
    kind: 'grant',
    title: itemTitle(grantRequestTitle(row, names), 'Access requested'),
    detail: itemDetail(row.reason ?? ''),
    session_id: null,
    created_at: isoOf(row.askedAt),
    resolved_at: null,
    href: NEEDS_YOU_HREF.accessRequest(row.id),
  };
}

/** A person's request to join the workspace, decided in Review. */
export function joinRequestItem(row: { requestId: string; requesterEmail: string; message: string | null; createdAt: Date }): SourceItem {
  return {
    id: NEEDS_YOU_ID.join(row.requestId),
    kind: 'join',
    title: itemTitle(`${row.requesterEmail} asks to join`, 'Someone asks to join'),
    detail: itemDetail(row.message ?? ''),
    session_id: null,
    created_at: isoOf(row.createdAt),
    resolved_at: null,
    href: NEEDS_YOU_HREF.join(row.requestId),
  };
}

/** The sessions of an open ask: the asking session and its surface. */
export interface AskSessionPair {
  session_id: string;
  surface_session_id: string;
}

/**
 * May the caller see and decide this ask (the GET /asks filter, after the
 * private-channel check)? It opens the asking session or its surface, and
 * `mayDecide` allows it there. A connector approval is decided on the
 * session that made the call (the resolve route's rule): it needs that
 * session alone, and the caller opens it or reads it in Review, where its
 * control is. `reviewVisible` holds the sessions the caller's Review read
 * filter admits (`projectReadView`): empty without Review read.
 */
export function askListable(
  row: AskSessionPair & { kind?: string },
  ctx: {
    openable: ReadonlySet<string>;
    reviewVisible: ReadonlySet<string>;
    mayDecide: (pair: AskSessionPair) => boolean;
    /** A workspace manager: may grant most resources, so sees every access request. */
    mayGrant?: boolean;
  },
): boolean {
  // An access request shows no transcript: whoever may grant sees it, whatever
  // session asked. The granting route decides the allow (lib/grant-requests.ts).
  if (row.kind === 'grant' && ctx.mayGrant) return true;
  if (row.kind === 'approval') {
    if (!ctx.reviewVisible.has(row.session_id) && !ctx.openable.has(row.session_id)) return false;
    return ctx.mayDecide({ session_id: row.session_id, surface_session_id: row.session_id });
  }
  if (!ctx.openable.has(row.session_id) && !ctx.openable.has(row.surface_session_id)) return false;
  return ctx.mayDecide(row);
}

/** The row id of a GET /asks id (`<kind>:<row id>`). */
export function rowIdOf(askId: string): string {
  return askId.slice(askId.indexOf(':') + 1);
}

/** The line a question shows: its text, else its header (the GET /asks title rule). */
export function questionHeadline(questions: unknown): string | null {
  const first = Array.isArray(questions) ? (questions[0] as { header?: unknown; question?: unknown } | undefined) : undefined;
  if (typeof first?.question === 'string' && first.question.trim()) return first.question;
  return typeof first?.header === 'string' ? first.header : null;
}

/** A Review inbox item (`listInboxItems`, `serializeReviewItem`, the adapters) in the fields Needs you reads. */
export interface InboxItemFields {
  review_item_id: string;
  kind?: string;
  title: string;
  summary: string;
  detail: unknown;
  risk?: 'none' | 'low' | 'medium' | 'high';
  /** The person assigned to an output. Absent: read from `metadata.work`. */
  reviewer_id?: string | null;
  metadata?: unknown;
  origin_session_id: string | null;
  created_at: string;
  acted_at: string | null;
}

/** A Review inbox item as a Needs you item. `resolved`: give it `resolved_at` from `acted_at`. */
export function inboxItem(item: InboxItemFields, resolved: boolean): SourceItem {
  const inboxId = item.review_item_id;
  const isCr = inboxId.startsWith('cr:');
  const isCall = inboxId.startsWith('call:');
  const { outcome_summary: said, description } = (isCr && item.detail && typeof item.detail === 'object' ? item.detail : {}) as { outcome_summary?: unknown; description?: unknown };
  const reviewKind = !isCr && !isCall && (item.kind === 'output' || item.kind === 'decision' || item.kind === 'batch') ? item.kind : null;
  const work = (item.metadata as { work?: { reviewer_id?: string; events?: { kind: string; at: string }[] } } | null | undefined)?.work;
  const assigned = item.reviewer_id ?? work?.reviewer_id ?? null;
  // An output waits from its newest version: the person has not seen that one.
  const submittedAt = reviewKind === 'output' ? work?.events?.filter((event) => event.kind === 'submitted').at(-1)?.at : undefined;
  return {
    id: isCr || isCall ? inboxId : NEEDS_YOU_ID.review(inboxId),
    kind: isCr ? 'change_request' : isCall ? 'approval' : 'review',
    title: itemTitle(item.title, isCr ? 'A change waits for review' : 'An item waits for review'),
    detail: itemDetail(isCr ? (said ?? description) : item.summary),
    ...(reviewKind ? { review_kind: reviewKind } : {}),
    ...(item.risk ? { risk: item.risk } : {}),
    reviewer_id: assigned,
    session_id: item.origin_session_id,
    created_at: isoOf(submittedAt ?? item.created_at),
    resolved_at: resolved && item.acted_at ? isoOf(item.acted_at) : null,
    href: NEEDS_YOU_HREF.review(inboxId),
  };
}
