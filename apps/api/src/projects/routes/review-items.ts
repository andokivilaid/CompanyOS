// ─── Review Center ──────────────────────────────────────────────────────────
// Per-project human-in-the-loop inbox. Agents submit outputs / decisions /
// batches for review; humans approve, reject, request changes, or answer. Native
// items only this pass — change requests and connector/tunnel approvals are folded
// in by adapters later.

import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { relayReviewCard } from '../../channels/turn-relay';
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json, lenientBody, queryText } from '../../openapi';
import type { AppEnv } from '../../types';
import { isUuid } from '../../shared/validate';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { AnyObject, projectsApp } from '../lib/app';
import { approvalCallerOf } from '../lib/http-approval-caller';
import { loadVisibleSession } from '../lib/access';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { inferAuditSource } from '../../shared/audit';
import { markApprovalCardDecided } from '../../channels/approval-card-relay';
import { assertMayRunSessionAgent, mayRunSessionAgent } from '../lib/http-session-agent-gate';
import { projectCapabilityAllowed } from '../lib/http-project-access';
import { actOnWork, resendAnswer, type ReviewWorkRow as ReviewItemRow, humanReviewer, SESSION_GONE, WorkError, workAction, workAnchor, workSubmission, submitWork, type ReviewWork } from '../review-work';
import { mayPromptSession } from '../lib/change-request-prompt';
import {
  assertTakeoverSight,
  eligibleReviewers,
  evidenceOf,
  handoffShares,
  presentWorkTo,
  promptableWorkSessions,
  resolveReviewFiles,
  reviewOrigin,
  reviewReadView,
  verifyReviewFiles,
  workSessionLive,
} from '../review-work-access';
import { agentFilterNames, labelReviewItems } from '../review-item-origin';
import { isAdaptedId } from '../review-adapters';
import { snoozeReview, snoozeUntil, unsnoozeReview } from '../review-snooze';
import { personUserId } from './session-watch';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import {
  REVIEW_PAGE_DEFAULT_LIMIT,
  REVIEW_PAGE_MAX_LIMIT,
  type ReviewSegment,
  BULK_MAX_IDS,
  applyVerdict,
  BULK_RESULT_CODES,
  bulkActReview,
  decodeInboxCursor,
  getInboxItem,
  getReviewItemById,
  insertReviewItem,
  isReviewVerdict,
  isSubmittableKind,
  listInboxItems,
  lowRiskReadyTotal,
  reviewSummary,
  serializeReviewItem,
} from '../review-items';
import { workspaceIdParam } from '../../shared/route-params';

const KINDS = ['change', 'approval', 'output', 'decision', 'batch'] as const;
const RISKS = ['none', 'low', 'medium', 'high'] as const;
const SEGMENTS = ['needs_you', 'waiting', 'done'] as const;

/** Every verdict the act route takes: the first five for any item, the rest for an output (`metadata.work`). */
const ACT_VERDICTS = ['approve', 'reject', 'changes', 'answer', 'dismiss', 'comment', 'ask', 'takeover', 'reassign', 'assign_agent', 'resend'] as const;

const AGENT_NAME_MAX = 64;

/** The fields of a chat card (`relayReviewCard`). */
const cardOf = (row: ReviewItemRow) => ({
  review_item_id: row.reviewItemId,
  kind: row.kind,
  risk: row.risk,
  title: row.title,
  summary: row.summary,
});

/** An agent looks at the version, after the answer is sent, then the reviewer hears about it: a person can decide meanwhile. */
function startAgentReview(row: ReviewItemRow): void {
  void import('../review-automation').then((m) => m.carryReview(row)).catch((error) => logger.error('[review-items] agent review failed', { error: String(error) }));
}

/** Both snooze routes: a person who may decide an open item changes their own snooze and reads the item back. */
async function snoozeRoute(c: Context<AppEnv>, change: (id: string, userId: string, revision: number) => Promise<void>) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_REVIEW_ACT);
  const userId = personUserId(c, loaded);
  if (!userId) return c.json({ error: 'Only a person can snooze a review' }, 403);
  const id = c.req.param('reviewItemId') ?? '';
  if (isAdaptedId(id)) return c.json({ error: 'Only an output or a decision can be snoozed' }, 409);
  const view = await reviewReadView(c, loaded, id);
  const caller = await approvalCallerOf(c, loaded, projectId);
  const read = async () => {
    const item = await getInboxItem(projectId, id, async () => caller, view);
    if (!item) return null;
    await labelReviewItems(loaded.row, view, [item]);
    await presentWorkTo(c, loaded, [item], caller, true, await promptableWorkSessions(loaded, view, [item]));
    return item;
  };
  const before = await read();
  if (!before) return c.json({ error: 'Review item not found' }, 404);
  const work = before.metadata?.work as (ReviewWork & { can_act?: boolean }) | undefined;
  if (work ? !work.can_act : before.status !== 'needs_you' && !before.snooze) {
    return c.json({ error: 'This item does not wait on you' }, 409);
  }
  await change(id, userId, work?.revision ?? 0);
  return c.json((await read()) ?? before, 200);
}

export function registerReviewItemsRoutes(): void {
  // GET /v1/projects/:projectId/review/summary
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review/summary',
      operationId: 'review.summary.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'Count the review items that need you',
      description:
        'How many review items wait on the caller (the Needs you segment of `GET /review/items` that the caller may decide), in total and by originating session. Counts only: the always-mounted badges poll this, not the list.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
      },
      responses: {
        200: json(
          z.object({
            needs_you_total: z.number().int(),
            needs_you_by_session: z.record(z.string(), z.number().int()),
            segment_totals: z.object({ waiting: z.number().int(), done: z.number().int() }),
          }),
          'Needs-you counts, and how many items Waiting and Done hold',
        ),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      );
      return c.json(
        await reviewSummary(
          projectId,
          () => approvalCallerOf(c, loaded, projectId),
          await reviewReadView(c, loaded),
          // Who may not decide is not waited on: the same count Needs you gives.
          await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_REVIEW_ACT),
        ),
        200,
      );
    },
  );

  // GET /v1/projects/:projectId/review/items?segment=&kind=&session_id=&limit=&cursor=
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review/items',
      operationId: 'review.items.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'List review items (approvals and change requests)',
      description:
        'One page of the inbox: Needs you, then Waiting, then Done. Needs you and Waiting are newest first by when they were raised; Done is newest first by when they were decided. `low_risk_ready_total` counts every open change the caller may read that is low risk and ready to merge, on every page. Pass `next_cursor` back as `cursor` for the next page; `null` means the last page. A walk is not a snapshot: an item whose status changes between two pages can come back on a later page or be missed.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z
          .object({
            segment: queryText('`needs_you`, `waiting` or `done`. Default: all three. Anything else is a 400.'),
            kind: queryText('`change`, `approval`, `output`, `decision` or `batch`. Default: every kind. Anything else is a 400.'),
            session_id: queryText('Only the items raised from this session (a UUID).'),
            agent: queryText('Only the items raised by sessions of this agent (its slug, at most 64 characters).'),
            limit: queryText(
              `Items per page, an integer from 1 to ${REVIEW_PAGE_MAX_LIMIT}. Default ${REVIEW_PAGE_DEFAULT_LIMIT}. Anything else is a 400.`,
            ),
            cursor: queryText('The `next_cursor` of the previous page. A malformed cursor is a 400.'),
          })
          .passthrough(),
      },
      responses: {
        200: json(
          z.object({ review_items: z.array(AnyObject), next_cursor: z.string().nullable(), low_risk_ready_total: z.number().int().optional() }),
          'Review items',
        ),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      );

      const segment = normalizeString(c.req.query('segment'))?.toLowerCase();
      if (segment && !SEGMENTS.includes(segment as (typeof SEGMENTS)[number])) {
        return c.json({ error: 'Invalid segment' }, 400);
      }
      const kind = normalizeString(c.req.query('kind'))?.toLowerCase();
      if (kind && !KINDS.includes(kind as (typeof KINDS)[number])) {
        return c.json({ error: 'Invalid kind' }, 400);
      }
      const sessionId = normalizeString(c.req.query('session_id'));
      if (sessionId && !isUuid(sessionId)) return c.json({ error: 'Invalid session_id' }, 400);
      const agent = normalizeString(c.req.query('agent'));
      if (agent && agent.length > AGENT_NAME_MAX) return c.json({ error: 'Invalid agent' }, 400);
      // normalizeString answers null for an absent param: test nullish, or
      // Number(null) is 0 and every plain list is refused.
      const rawLimit = normalizeString(c.req.query('limit'));
      const limit = rawLimit == null ? REVIEW_PAGE_DEFAULT_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > REVIEW_PAGE_MAX_LIMIT) {
        return c.json({ error: `limit must be an integer from 1 to ${REVIEW_PAGE_MAX_LIMIT}` }, 400);
      }
      const rawCursor = normalizeString(c.req.query('cursor'));
      const after = rawCursor ? decodeInboxCursor(rawCursor) : null;
      if (rawCursor && !after) return c.json({ error: 'Invalid cursor' }, 400);

      const [view, caller, agents] = await Promise.all([
        reviewReadView(c, loaded),
        approvalCallerOf(c, loaded, projectId),
        agent ? agentFilterNames(loaded.row, agent) : undefined,
      ]);
      const [page, lowRiskReady] = await Promise.all([
        listInboxItems(
          projectId,
          {
            segment: segment as ReviewSegment | undefined,
            kind: kind as (typeof KINDS)[number] | undefined,
            sessionId: sessionId ?? undefined,
            agents,
            limit,
            after,
          },
          async () => caller,
          view,
        ),
        // Every page, not only this one: "Low risk N" and Merge all count from it.
        lowRiskReadyTotal(projectId, view).catch(() => null),
      ]);
      await labelReviewItems(loaded.row, view, page.items);
      if (page.items.some((item) => item.metadata?.work || item.kind === 'decision')) {
        await presentWorkTo(
          c,
          loaded,
          page.items,
          caller,
          await projectCapabilityAllowed(
            c,
            loaded.userId,
            loaded.row.accountId,
            projectId,
            PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
          ),
          await promptableWorkSessions(loaded, view, page.items),
        );
      }
      return c.json({
        review_items: page.items,
        next_cursor: page.nextCursor,
        ...(lowRiskReady === null ? {} : { low_risk_ready_total: lowRiskReady }),
      });
    },
  );

  // GET /v1/projects/:projectId/review/items/:reviewItemId
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review/items/{reviewItemId}',
      operationId: 'review.items.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'Get a review item',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), reviewItemId: z.string() }),
        query: z.object({ reviewer_ids: queryText('Check up to 20 comma-separated member IDs for reassignment. Also lists the agents that can review; empty lists only those.') }).passthrough(),
      },
      responses: {
        200: json(z.object({ review_item: AnyObject }), 'Review item'),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      );

      // A native id, `cr:<cr_id>` or a `call:<execution_id>`, in the list's
      // shape: a link to an item does not depend on its page. A connector call
      // reads pending, expired, or decided (approved / denied, with next_step).
      const view = await reviewReadView(c, loaded, c.req.param('reviewItemId'));
      const item = await getInboxItem(
        projectId,
        c.req.param('reviewItemId'),
        () => approvalCallerOf(c, loaded, projectId),
        view,
      );
      if (!item) return c.json({ error: 'Review item not found' }, 404);
      await labelReviewItems(loaded.row, view, [item]);
      // A decision carries no versions, only the reader's own snooze.
      if (item.kind === 'decision') await presentWorkTo(c, loaded, [item], await approvalCallerOf(c, loaded, projectId), false);
      if (item.metadata?.work) {
        const promptable = await promptableWorkSessions(loaded, view, [item]);
        await presentWorkTo(
          c,
          loaded,
          [item],
          await approvalCallerOf(c, loaded, projectId),
          await projectCapabilityAllowed(
            c,
            loaded.userId,
            loaded.row.accountId,
            projectId,
            PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
          ),
          promptable,
        );
        const candidates = c.req.query('reviewer_ids');
        const work = item.metadata.work as ReviewWork & { can_act?: boolean; eligible_reviewer_ids?: string[]; eligible_reviewer_agents?: { id: string; name: string }[] };
        if (candidates !== undefined && work.can_act && item.origin_session_id && promptable.has(item.origin_session_id)) {
          const ids = candidates.split(',').filter(Boolean);
          if (ids.length > 20 || !ids.every((id) => isUuid(id))) return c.json({ error: 'Invalid reviewers' }, 400);
          const { eligibleReviewerAgents } = await import('../review-automation');
          [work.eligible_reviewer_ids, work.eligible_reviewer_agents] = await Promise.all([
            eligibleReviewers(c, loaded, item.origin_session_id, work, ids),
            eligibleReviewerAgents(loaded.row, loaded.userId, item.agent ?? ''),
          ]);
        }
      }
      return c.json({ review_item: item });
    },
  );

  // POST /v1/projects/:projectId/review/items  (agent submits output|decision|batch)
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/review/items',
      operationId: 'review.items.submit',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_SUBMIT,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'Create a review item',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            kind: z.enum(['output', 'decision', 'batch']).openapi({ description: 'Review item kind.' }),
            title: z.string().openapi({ description: 'Title.' }),
            summary: z.string().optional().openapi({ description: 'Short summary.' }),
            risk: z.string().optional().openapi({ description: 'Risk level. Default none.' }),
            detail: z.record(z.string(), z.any()).optional().openapi({ description: 'Structured detail shown to the reviewer.' }),
            session_id: z.string().optional().openapi({ description: 'Originating session.' }),
            work: workSubmission.optional(),
            agent: z.string().optional().openapi({ description: 'Agent that raised it.' }),
          }) } } },
      },
      responses: {
        201: json(AnyObject, 'The created review item'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Human gate: submitting a reviewable needs project.review.submit. Every
      // built-in role holds it; a custom role that unchecks it is denied here.
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_SUBMIT,
      );

      const kind = normalizeString(body.kind);
      if (!isSubmittableKind(kind)) {
        return c.json({ error: 'kind must be one of output, decision, batch' }, 400);
      }
      const title = normalizeString(body.title);
      if (!title) return c.json({ error: 'title is required' }, 400);

      const risk = normalizeString(body.risk)?.toLowerCase() ?? 'none';
      if (!RISKS.includes(risk as (typeof RISKS)[number])) {
        return c.json({ error: 'Invalid risk' }, 400);
      }
      const detail =
        body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)
          ? (body.detail as Record<string, unknown>)
          : {};

      // The origin session must be one the caller may open: an item raised
      // against another member's private session would surface there.
      const originSessionId: string | null = normalizeString(body.session_id ?? body.sessionId);
      if (body.work !== undefined) {
        const parsed = workSubmission.safeParse(body.work);
        // Off, nothing new enters Review. A new version still answers a request for changes on an output that is in it.
        const off = parsed.success && parsed.data.review_item_id ? null : requireFeatureFlag(c, loaded.row.metadata, 'review_outcome');
        if (off) return off;
        const origin = originSessionId ?? callerKortixSessionId(c);
        if (!parsed.success || !origin || kind !== 'output' || title.length > 500) {
          return c.json({ error: 'Provide an output, its session, and each file as an artifact ID or as a path with a full commit ID.' }, 400);
        }
        try {
          const work = parsed.data;
          const previous = work.review_item_id
            ? await getReviewItemById(work.review_item_id, projectId, await reviewReadView(c, loaded, work.review_item_id))
            : null;
          if (
            work.review_item_id &&
            (!previous?.metadata?.work || previous.originSessionId !== origin || previous.createdBy !== loaded.userId)
          ) {
            throw new WorkError(404, 'Review not found.');
          }
          const prior = previous?.metadata?.work as ReviewWork | undefined;
          const files = await resolveReviewFiles(c, loaded, work.files);
          const { reviewerId, agent, shareArtifactIds } = await reviewOrigin(
            c,
            loaded,
            origin,
            prior ? [...evidenceOf(prior), ...files] : files,
            prior?.reviewer_id ?? work.reviewer_id,
            !!prior,
          );
          const agentReviewer = work.reviewer_agent
            ? await (await import('../review-automation')).namedReviewer(loaded.row, reviewerId, work.reviewer_agent, agent ?? '')
            : null;
          if (work.reviewer_agent && !agentReviewer) {
            throw new WorkError(400, 'Choose another agent to check this. It must be on in this workspace, and not you.');
          }
          const measuredRisk = await verifyReviewFiles(c, loaded, files);
          const { row, created } = await submitWork({
            accountId: loaded.row.accountId,
            projectId,
            kind,
            title,
            agent,
            summary: normalizeString(body.summary) ?? '',
            // A human may request extra caution. Session labels never decide eligibility.
            risk: !callerKortixSessionId(c) && (risk === 'high' || risk === 'medium') ? 'high' : measuredRisk,
            originSessionId: origin,
            createdBy: loaded.userId,
            reviewerId,
            work,
            files,
            shareArtifactIds,
            oneReviewPerWork: resolveFeatureFlag(loaded.row.metadata, 'review_outcome'),
            // It checks first. The person still decides: an agent never picks who approves its own work.
            ...(agentReviewer && { agentReviewer: { ...agentReviewer, decides: false } }),
          });
          // The idempotency key may replay an item that has since acquired new evidence.
          const view = await reviewReadView(c, loaded, row.reviewItemId);
          if (!created && !await getReviewItemById(row.reviewItemId, projectId, view)) {
            throw new WorkError(404, 'Review not found.');
          }
          // With the flag off a new version still arrives, and only a person decides it.
          if (created && resolveFeatureFlag(loaded.row.metadata, 'review_outcome')) {
            startAgentReview(row);
          }
          if (created) {
            // A person who works in Slack or Teams sees it there, with a link: an output is decided in Kortix, next to its files.
            void relayReviewCard(origin, { ...cardOf(row), review_path: `/workspaces/${projectId}/review?id=${row.reviewItemId}` }).catch(() => {});
          }
          const item = serializeReviewItem(row);
          await labelReviewItems(loaded.row, view, [item]);
          await presentWorkTo(
          c,
          loaded,
            [item],
            await approvalCallerOf(c, loaded, projectId),
            await projectCapabilityAllowed(
              c,
              loaded.userId,
              loaded.row.accountId,
              projectId,
              PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
            ),
          );
          return c.json(item, 201);
        } catch (error) {
          if (error instanceof WorkError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      }
      if (
        originSessionId &&
        !(await loadVisibleSession(loaded, originSessionId, c.get('sessionId') ?? null, callerKortixSessionId(c)))
      ) {
        return c.json({ error: 'Session not found' }, 404);
      }

      const row = await insertReviewItem({
        accountId: loaded.row.accountId,
        projectId,
        kind,
        title,
        summary: normalizeString(body.summary) ?? '',
        risk: risk as (typeof RISKS)[number],
        detail,
        agent: normalizeString(body.agent) ?? '',
        originSessionId,
        createdBy: loaded.userId,
      });
      // If this was submitted from a live Slack session, post an actionable card
      // into that thread so a human can approve/deny it right there. Best-effort and
      // a no-op for web sessions (postReviewCard returns early when there's no live
      // Slack turn). Fire-and-forget so a slow Slack API never delays the 201.
      if (row.originSessionId) {
        void relayReviewCard(row.originSessionId, cardOf(row)).catch(() => {});
      }
      const item = serializeReviewItem(row);
      await labelReviewItems(loaded.row, await reviewReadView(c, loaded, row.reviewItemId), [item]);
      return c.json(item, 201);
    },
  );

  // POST /v1/projects/:projectId/review/items/:reviewItemId/act
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/review/items/{reviewItemId}/act',
      operationId: 'review.items.act',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'Approve, reject or act on a review item',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), reviewItemId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            verdict: z.enum(ACT_VERDICTS).openapi({ description: 'Decision on the item.' }),
            revision: z.number().int().positive().optional(),
            reviewer_id: z.string().uuid().optional(),
            reviewer_agent: z.string().optional().openapi({ description: '`assign_agent`: the agent that decides for you.' }),
            key: z.string().optional(),
            anchor: workAnchor.optional(),
            feedback: z.string().optional().openapi({ description: 'Comment or answer text.' }),
          }) } } },
      },
      responses: {
        200: json(AnyObject, 'The updated review item'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const reviewItemId = c.req.param('reviewItemId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      );

      const verdict = normalizeString(body.verdict);
      // A verdict no item takes is a bad request, whatever the item.
      if (!verdict || !(ACT_VERDICTS as readonly string[]).includes(verdict)) {
        return c.json({ error: `verdict must be one of ${ACT_VERDICTS.join(', ')}` }, 400);
      }
      // Adapted items (change requests, connector approvals) act through their own
      // source flow, not the review act endpoint.
      if (isAdaptedId(reviewItemId)) {
        return c.json({ error: 'Act on this item from its source view' }, 409);
      }
      const view = await reviewReadView(c, loaded, reviewItemId);
      const closing = verdict === 'approve' || verdict === 'reject' ? { userId: loaded.userId } : undefined;
      const existing = await getReviewItemById(reviewItemId, projectId, view, closing);
      if (!existing) return c.json({ error: 'Review item not found' }, 404);

      // An output with no session left passed its own check in the read above.
      const orphan = !!existing.metadata?.work && !existing.originSessionId;
      if (
        !orphan &&
        !(await view.allows({
          sessionId: existing.originSessionId,
          createdBy: existing.metadata?.work ? null : existing.createdBy,
        }))
      ) {
        return c.json({ error: 'Review item not found' }, 404);
      }
      if (existing.metadata?.work) {
        const caller = await approvalCallerOf(c, loaded, projectId);
        const reply =
          verdict === 'comment' && !!caller.callerSessionId && caller.callerSessionId === existing.originSessionId;
        const actorId = reply ? loaded.userId : humanReviewer(caller);
        if (!actorId) return c.json({ error: 'A person must respond to this review.' }, 403);
        const parsed = workAction.safeParse(body);
        if (!parsed.success)
          return c.json(
            { error: 'Open the current version and include a request key and any required feedback.' },
            400,
          );
        try {
          const origin = existing.originSessionId ?? '';
          const live = await workSessionLive(projectId, origin);
          if (!live && !closing) return c.json({ error: SESSION_GONE }, 409);
          const work = existing.metadata.work as ReviewWork;
          const canPrompt =
            !reply && live && (await view.openableSessionIds([origin])).has(origin) && (await mayPromptSession(c, loaded, origin));
          // Comments can also reach the agent in a later request for changes.
          if (!reply && live && parsed.data.verdict !== 'reject' && !canPrompt) {
            return c.json({ error: 'You cannot send a response to this session.' }, 403);
          }
          if (parsed.data.verdict === 'assign_agent' && !resolveFeatureFlag(loaded.row.metadata, 'review_outcome')) {
            throw new WorkError(403, 'Agent reviews are off in this workspace.');
          }
          if (parsed.data.verdict === 'takeover') await assertTakeoverSight(loaded, work, actorId);
          if (parsed.data.verdict === 'approve' || parsed.data.verdict === 'takeover') await verifyReviewFiles(c, loaded, work.files);
          if (live && ['approve', 'changes', 'ask', 'assign_agent', 'resend'].includes(parsed.data.verdict)) {
            await assertMayRunSessionAgent(c, loaded, projectId, origin);
          }
          const skipRejectionDelivery =
            live && parsed.data.verdict === 'reject' && (!canPrompt || !(await mayRunSessionAgent(c, loaded, projectId, origin)));
          const [eligibleReviewerId] = parsed.data.reviewer_id
            ? await eligibleReviewers(c, loaded, origin, work, [parsed.data.reviewer_id])
            : [];
          const eligibleAgent = parsed.data.reviewer_agent
            ? await (await import('../review-automation')).namedReviewer(loaded.row, actorId, parsed.data.reviewer_agent, existing.agent)
            : null;
          const { verdict: asked, ...rest } = parsed.data;
          const row = asked === 'resend' ? await resendAnswer(existing, actorId, rest.revision) : await actOnWork({
            eligibleAgent,
            eligibleReviewerId,
            shareArtifactIds: eligibleReviewerId ? await handoffShares(c, loaded, work, eligibleReviewerId) : [],
            row: existing,
            actorId,
            input: { ...rest, verdict: asked },
            canTakeOver: caller.isManager && canPrompt,
            skipRejectionDelivery,
            ...(reply && { agentId: existing.agent || 'author', agentName: existing.agent || 'Author' }),
          });
          if (asked === 'assign_agent' || asked === 'reassign') startAgentReview(row);
          const item = serializeReviewItem(row);
          await labelReviewItems(loaded.row, view, [item]);
          await presentWorkTo(c, loaded, [item], caller, true);
          return c.json(item);
        } catch (error) {
          if (error instanceof WorkError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      }
      if (body.revision !== undefined || body.anchor !== undefined)
        return c.json({ error: 'This item has no submitted version.' }, 409);
      if (!isReviewVerdict(verdict)) {
        return c.json(
          { error: 'verdict must be one of approve, reject, changes, answer, dismiss' },
          400,
        );
      }
      const row = await applyVerdict(reviewItemId, projectId, {
        verdict,
        feedback: normalizeString(body.feedback),
        actingUserId: loaded.userId,
      });
      // Null after the read above: another reviewer decided it first.
      if (!row) return c.json({ error: 'Review item is already decided' }, 409);
      const item = serializeReviewItem(row);
      await labelReviewItems(loaded.row, view, [item]);
      return c.json(item);
    },
  );

  // PUT and DELETE /v1/projects/:projectId/review/items/:reviewItemId/snooze
  const snoozeParams = z.object({ workspaceId: z.string(), reviewItemId: z.string() });
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/review/items/{reviewItemId}/snooze',
      operationId: 'review.items.snooze',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      'x-kortix-exposure': 'human',
      tags: ['review'],
      summary: 'Put a review item off for later',
      description:
        "An output or a decision waits instead of needing the caller until `until`, or until they bring it back when `until` is null. Only the caller's own list changes. A new version ends it. A person's own credential only.",
      ...auth,
      request: {
        params: snoozeParams,
        body: { content: { 'application/json': { schema: z.object({
          until: z.string().nullable().openapi({ description: 'A future ISO 8601 time, at most a year ahead. Null: no end.' }),
        }) } } },
      },
      responses: { 200: json(AnyObject, 'The review item'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const until = snoozeUntil((await readJsonObject(c)).until);
      if (until === undefined) return c.json({ error: 'until must be a future time within a year, or null' }, 400);
      return snoozeRoute(c, (id, userId, revision) => snoozeReview(id, userId, revision, until));
    },
  );
  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/review/items/{reviewItemId}/snooze',
      operationId: 'review.items.unsnooze',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      'x-kortix-exposure': 'human',
      tags: ['review'],
      summary: 'Bring a snoozed review item back',
      ...auth,
      request: { params: snoozeParams },
      responses: { 200: json(AnyObject, 'The review item'), ...errors(403, 404, 409) },
    }),
    async (c) => snoozeRoute(c, (id, userId) => unsnoozeReview(id, userId)),
  );

  // POST /v1/projects/:projectId/review/bulk  ({ ids, verdict })
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/review/bulk',
      operationId: 'review.items.bulk_act',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      'x-kortix-exposure': 'agent',
      tags: ['review'],
      summary: 'Act on several review items at once',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            ids: z.array(z.string()).openapi({ description: 'Review item ids (native, call:<execution_id>), at most 50. review_item_ids is accepted as an alias.' }),
            verdict: z.enum(['approve', 'reject', 'changes', 'answer', 'dismiss']).openapi({ description: 'Decision applied to every item.' }),
          }) } } },
      },
      responses: {
        200: json(
          z.object({
            updated: z.number(),
            review_items: z.array(AnyObject),
            results: z
              .array(z.object({ id: z.string(), ok: z.boolean(), code: z.enum(BULK_RESULT_CODES).optional() }))
              .openapi({ description: 'One entry per requested id, in request order.' }),
          }),
          'Bulk result',
        ),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      const verdict = normalizeString(body.verdict);
      if (!isReviewVerdict(verdict)) {
        return c.json(
          { error: 'verdict must be one of approve, reject, changes, answer, dismiss' },
          400,
        );
      }
      const idsRaw = Array.isArray(body.ids)
        ? body.ids
        : Array.isArray(body.review_item_ids)
          ? body.review_item_ids
          : null;
      const ids = (idsRaw ?? []).filter((x: unknown): x is string => typeof x === 'string');
      if (ids.length === 0) return c.json({ error: 'ids must be a non-empty array' }, 400);
      if (ids.length > BULK_MAX_IDS) {
        return c.json({ error: `ids may hold at most ${BULK_MAX_IDS} items` }, 400);
      }
      // Each source keeps its single-item authorization: native items need
      // project.review.act (as the act route); a connector call needs the
      // resolve rule (manager or launcher), checked per id.
      if (ids.some((id: string) => !isAdaptedId(id))) {
        await assertProjectCapability(
          c,
          loaded.userId,
          loaded.row.accountId,
          projectId,
          PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
        );
      }

      const view = await reviewReadView(c, loaded);
      const { rows, results } = await bulkActReview(ids, projectId, {
        view,
        verdict,
        accountId: loaded.row.accountId,
        caller: await approvalCallerOf(c, loaded, projectId),
        auditSource: inferAuditSource(c.get('authType'), 'human'),
        updateStaleCard: (row, decision) =>
          markApprovalCardDecided({ projectId, row, decision, note: '', actorUserId: loaded.userId }),
      });
      const items = rows.map(serializeReviewItem);
      await labelReviewItems(loaded.row, view, items);
      return c.json({ updated: rows.length, review_items: items, results });
    },
  );
}
