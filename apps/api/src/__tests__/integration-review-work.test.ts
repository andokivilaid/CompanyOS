import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMemberships, accounts, projectSessions, projects, reviewItems, sessionLifecycleCommands } from '@kortix/db';
import { agentProfiles, iamRoles, roleAssignments } from '@kortix/db/schema';
import { checkMergeReview, runReviewAgentChecksTick, runWorkReview } from '../projects/review-automation';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import {
  applyVerdict,
  bulkApplyVerdict,
  bulkActReview,
  getReviewItemById,
  getInboxItem,
  listInboxItems,
  reviewSummary,
  serializeReviewItem,
} from '../projects/review-items';
import {
  actOnWork,
  presentWork,
  resendAnswer,
  submitWork as submitPinned,
  workAction,
  workSubmission,
  type ReviewWork,
} from '../projects/review-work';
import { tellReviewer } from '../projects/review-work-notify';
import { resolvedAskNotifications } from '../notifications/inbox-resolution';
import { snoozeReview, snoozeUntil, unsnoozeReview } from '../projects/review-snooze';
import { scopedWorkWhere } from '../projects/review-work-access';
import { readOpenReview, readResolvedReview, type NeedsYouCaller } from '../projects/lib/needs-you/stores';
import type { ApprovalCaller } from '../projects/lib/approval-authority';

/** Repository files are their own pin. */
const submitWork = (input: Omit<Parameters<typeof submitPinned>[0], 'files'>) =>
  submitPinned({ ...input, files: input.work.files.flatMap((file) => ('path' in file ? [file] : [])) });

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const originSessionId = crypto.randomUUID();
const reviewerId = crypto.randomUUID();
const manager = crypto.randomUUID();
const file = { path: 'clip.mp4', ref: 'e'.repeat(40) };
const submission = {
  projectId,
  accountId,
  originSessionId,
  createdBy: reviewerId,
  reviewerId,
  agent: 'Editor',
  title: 'Is this ready?',
  kind: 'output' as const,
  work: { key: 'clip', next: 'Prepare the draft', files: [file] },
};
const viewer = (id: string): ApprovalCaller => ({
  callerUserId: id,
  callerAuthType: 'supabase',
  callerSessionId: null,
  callerCredentialKind: 'jwt',
  isManager: id === manager,
});
const full = {
  where: () => undefined,
  allows: async () => true,
  refsWhere: () => undefined,
  refsVisible: async () => true,
};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Review work test' });
  await db
    .insert(projects)
    .values({ projectId, accountId, name: 'Review work test', repoUrl: 'https://example.test/review.git' });
  await db
    .insert(projectSessions)
    .values({ projectId, accountId, sessionId: originSessionId, branchName: originSessionId, createdBy: reviewerId });
});
afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, projectId));
  await db.delete(reviewItems).where(eq(reviewItems.projectId, projectId));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, projectId));
  await db.delete(projects).where(eq(projects.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

describe('revision-bound review', () => {
  test('file and feedback inputs require immutable versions and valid locations', () => {
    for (const path of [
      '/clip',
      '..',
      '../clip',
      'folder/../clip',
      'a//b',
      'https://example.test/clip',
      'folder\\clip',
    ]) {
      expect(workSubmission.safeParse({ ...submission.work, files: [{ ...file, path }] }).success).toBe(false);
    }
    expect(workSubmission.safeParse({ ...submission.work, files: [{ ...file, ref: 'main' }] }).success).toBe(false);
    const action = { verdict: 'changes', revision: 1, key: 'feedback' };
    expect(workAction.safeParse(action).success).toBe(false);
    for (const invalid of [{ ms: -1 }, { x: 1 }, { x: 1.1, y: 0 }]) {
      expect(
        workAction.safeParse({ ...action, feedback: 'Fix the cut', anchor: { path: file.path, ...invalid } }).success,
      ).toBe(false);
    }
  });

  test('an answer starts its own delivery, without waiting for the worker', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'delivery' } });
    const input = { revision: 1, verdict: 'approve' as const, key: 'delivery-ok' };
    const acted = await actOnWork({ row, actorId: reviewerId, canTakeOver: false, input });
    const event = (acted.metadata!.work as ReviewWork).events.at(-1)!;
    const command = () =>
      db
        .select({ attempts: sessionLifecycleCommands.attempts, id: sessionLifecycleCommands.commandId })
        .from(sessionLifecycleCommands)
        .where(eq(sessionLifecycleCommands.idempotencyKey, `review-work:${event.id}`));
    let [found] = await command();
    for (let i = 0; i < 50 && found.attempts === 0; i++) {
      await Bun.sleep(20);
      [found] = await command();
    }
    expect(found.attempts).toBeGreaterThan(0);
    await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, found.id));
    await db.delete(reviewItems).where(eq(reviewItems.reviewItemId, row.reviewItemId));
  });

  test('a snoozed output waits for its reviewer alone, until its time, a new version, or they bring it back', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'snooze' } });
    const id = row.reviewItemId;
    const me = async () => viewer(reviewerId);
    const read = async () => {
      const [needs, waiting, summary] = await Promise.all([
        listInboxItems(projectId, { segment: 'needs_you' }, me, full),
        listInboxItems(projectId, { segment: 'waiting' }, me, full),
        reviewSummary(projectId, me, full),
      ]);
      await presentWork(waiting.items, await me(), true);
      return {
        needs: needs.items.some((item) => item.review_item_id === id),
        waiting: waiting.items.find((item) => item.review_item_id === id),
        count: summary.needs_you_total,
      };
    };
    const open = await read();
    expect(open).toMatchObject({ needs: true, waiting: undefined });

    const until = new Date(Date.now() + 3_600_000);
    await snoozeReview(id, reviewerId, 1, until);
    const held = await read();
    expect(held).toMatchObject({ needs: false, count: open.count - 1, waiting: { status: 'waiting' } });
    // It can still be decided while it is snoozed.
    expect(held.waiting!.metadata.work).toMatchObject({ can_act: true });
    expect(held.waiting).toMatchObject({ snooze: { until: until.toISOString() } });

    await snoozeReview(id, reviewerId, 1, null);
    expect((await read()).waiting).toMatchObject({ snooze: { until: null } });
    // Its time came, or it was held at an older version than the one in review.
    await snoozeReview(id, reviewerId, 1, new Date(Date.now() - 1_000));
    expect((await read()).needs).toBe(true);
    await snoozeReview(id, reviewerId, 2, null);
    expect((await read()).needs).toBe(true);
    await snoozeReview(id, reviewerId, 1, null);
    await unsnoozeReview(id, reviewerId);
    expect(await read()).toMatchObject({ needs: true, count: open.count });
    // Another person's snooze changes nothing for the reviewer.
    await snoozeReview(id, manager, 1, null);
    expect((await read()).needs).toBe(true);
    await db.delete(reviewItems).where(eq(reviewItems.reviewItemId, id));
  });

  test('an item without versions can be snoozed too', async () => {
    const [row] = await db
      .insert(reviewItems)
      .values({ projectId, accountId, kind: 'decision', status: 'needs_you', title: 'Which name?', agent: 'Editor', originSessionId, createdBy: reviewerId })
      .returning();
    const me = async () => viewer(reviewerId);
    const has = async (segment: 'needs_you' | 'waiting', who = me) =>
      (await listInboxItems(projectId, { segment }, who, full)).items.some((item) => item.review_item_id === row.reviewItemId);
    await snoozeReview(row.reviewItemId, reviewerId, 0, null);
    expect([await has('needs_you'), await has('waiting')]).toEqual([false, true]);
    // The other people who may answer it still see it.
    expect(await has('needs_you', async () => viewer(manager))).toBe(true);
    const item = (await getInboxItem(projectId, row.reviewItemId, me, full))!;
    await presentWork([item], await me(), true);
    expect(item).toMatchObject({ status: 'waiting', snooze: { until: null } });
    await db.delete(reviewItems).where(eq(reviewItems.reviewItemId, row.reviewItemId));
  });

  test('a snooze ends at a future time within a year, or never', () => {
    const now = Date.parse('2026-12-01T00:00:00Z');
    expect(snoozeUntil(null, now)).toBeNull();
    expect(snoozeUntil('2026-12-02T09:00:00Z', now)).toEqual(new Date('2026-12-02T09:00:00Z'));
    for (const bad of ['2026-11-30T00:00:00Z', '2028-12-01T00:00:00Z', 'soon', undefined, 5]) expect(snoozeUntil(bad, now)).toBeUndefined();
  });

  test('one revision, one receipt under retries, contested decisions and legacy clients', async () => {
    const [first, retry] = await Promise.all([submitWork(submission), submitWork(submission)]);
    const { row } = first;
    const id = row.reviewItemId;
    expect(retry.row.reviewItemId).toBe(id);
    expect(first.created).not.toBe(retry.created);
    await expect(submitWork({ ...submission, title: 'Other' })).rejects.toMatchObject({ status: 409 });
    expect(await applyVerdict(id, projectId, { actingUserId: reviewerId, verdict: 'approve' })).toBeNull();
    expect(await bulkApplyVerdict([id], projectId, { actingUserId: reviewerId, verdict: 'approve' })).toHaveLength(0);
    expect((await reviewSummary(projectId, async () => viewer(reviewerId), full)).needs_you_total).toBe(1);
    expect((await reviewSummary(projectId, async () => viewer(manager), full)).segment_totals.waiting).toBe(1);
    const page = await listInboxItems(projectId, { segment: 'waiting' }, async () => viewer(manager), full);
    expect(page.items[0].review_item_id).toBe(id);
    await presentWork(page.items, viewer(manager), true, new Set([originSessionId]));
    expect(page.items[0].metadata.work).toMatchObject({ can_act: false, can_takeover: true });

    const action = { row, actorId: reviewerId, canTakeOver: false };
    const input = {
      revision: 1,
      verdict: 'changes' as const,
      key: 'edit',
      feedback: 'Extend the cut',
      anchor: { path: file.path, ms: 8000 },
    };
    await expect(actOnWork({ ...action, actorId: manager, input })).rejects.toMatchObject({ status: 403 });
    await expect(actOnWork({ ...action, input: { ...input, anchor: { path: 'other' } } })).rejects.toMatchObject({
      status: 400,
    });
    const comment = await actOnWork({ ...action, input: { ...input, key: 'note', verdict: 'comment' } });
    expect(comment.status).toBe('needs_you');
    const [change, duplicate] = await Promise.all([actOnWork({ ...action, input }), actOnWork({ ...action, input })]);
    expect(change.status).toBe('waiting');
    expect(change.metadata).toEqual(duplicate.metadata);
    await expect(actOnWork({ ...action, input: { ...input, feedback: 'different' } })).rejects.toMatchObject({
      status: 409,
    });
    const messages = await db
      .select()
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.sessionId, originSessionId));
    expect(messages).toHaveLength(1);
    expect(messages[0].payload.text).toStartWith('[Review] Changes requested on Is this ready? (version 1): Extend the cut');
    expect(messages[0].payload.text).toContain('"ms":8000');
    await db
      .update(sessionLifecycleCommands)
      .set({ status: 'succeeded' })
      .where(eq(sessionLifecycleCommands.commandId, messages[0].commandId));
    const receipt = serializeReviewItem(change);
    await presentWork([receipt], viewer(reviewerId), true);
    expect((receipt.metadata.work as ReviewWork).events[2].delivery).toBe('sent');
    const second = await submitWork({
      ...submission,
      work: {
        ...submission.work,
        files: [{ ...file, ref: 'a'.repeat(40) }],
        key: 'revision',
        expected_revision: 1,
        review_item_id: id,
      },
    });
    expect(second.row.reviewItemId).toBe(id);
    expect((second.row.metadata!.work as ReviewWork).revision).toBe(2);
    await expect(actOnWork({ ...action, input: { ...input, key: 'late' } })).rejects.toMatchObject({ status: 409 });
    const results = await Promise.allSettled(
      ['approve', 'reject'].map((verdict) =>
        actOnWork({
          ...action,
          row: second.row,
          input: { revision: 2, verdict: verdict as 'approve' | 'reject', key: verdict },
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, originSessionId)),
    ).toHaveLength(2);
  });

  test('a version still open for review is replaced by the next one, and only a decision closes it', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'open-1' } });
    const id = row.reviewItemId;
    const next = (key: string, expected_revision: number) =>
      submitWork({ ...submission, work: { ...submission.work, key, expected_revision, review_item_id: id } });
    // Asked for in the chat, with no verdict: the work comes back to the same review.
    const second = await next('open-2', 1);
    expect(second.row).toMatchObject({ reviewItemId: id, status: 'needs_you' });
    expect((second.row.metadata!.work as ReviewWork).revision).toBe(2);
    await expect(next('stale', 1)).rejects.toMatchObject({ status: 409 });
    // The decision names the version the person saw, so version 2 is never approved unseen.
    const action = { row, actorId: reviewerId, canTakeOver: false };
    await expect(actOnWork({ ...action, input: { revision: 1, verdict: 'approve', key: 'saw-1' } })).rejects.toMatchObject({ status: 409 });
    const approved = await actOnWork({ ...action, row: second.row, input: { revision: 2, verdict: 'approve', key: 'saw-2' } });
    expect(approved.status).toBe('approved');
    await expect(next('after', 2)).rejects.toMatchObject({ status: 409 });
  });

  test('bulk excludes private work, distinguishes visible versioned work, and never changes it', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'bulk' } });
    const id = row.reviewItemId;
    const options = { caller: viewer(manager), accountId, auditSource: 'human', verdict: 'approve' as const };
    const hidden = { ...full, where: () => sql`false`, allows: async () => false };
    expect((await bulkActReview([id], projectId, { ...options, view: hidden })).results[0].code).toBe('not_found');
    expect((await bulkActReview([id], projectId, { ...options, view: full })).results[0].code).toBe(
      'not_bulk_actionable',
    );
    expect((await reviewSummary(projectId, async () => viewer(reviewerId), hidden)).needs_you_total).toBe(0);
    expect((await listInboxItems(projectId, {}, async () => viewer(manager), hidden)).items).toHaveLength(0);
  });

  test('escalation leaves the review open for a human, permits discussion and prevents late approval', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'escalation' } });
    const action = { row, actorId: reviewerId, canTakeOver: false };
    const agent = { ...action, agentId: 'reviewer', agentName: 'Reviewer' };
    const base = { revision: 1, feedback: 'Please check.' };
    const raised = await actOnWork({ ...agent, input: { ...base, verdict: 'escalate', key: 'escalate' } });
    expect(raised.status).toBe('needs_you');
    await expect(actOnWork({ ...agent, input: { ...base, verdict: 'approve', key: 'late' } })).rejects.toMatchObject({
      status: 409,
    });
    const asked = await actOnWork({ ...action, input: { ...base, verdict: 'ask', key: 'ask' } });
    expect(asked.status).toBe('needs_you');
    const reply = await actOnWork({
      ...action,
      agentId: 'author',
      input: { ...base, verdict: 'comment', key: 'reply' },
    });
    expect((reply.metadata!.work as ReviewWork).events.at(-1)).toMatchObject({ agent_id: 'author', kind: 'comment' });
    const denied = await actOnWork({
      ...action,
      skipRejectionDelivery: true,
      input: { ...base, verdict: 'reject', key: 'deny' },
    });
    expect(denied.status).toBe('rejected');
    expect((denied.metadata!.work as ReviewWork).events.at(-1)).toMatchObject({ delivery: 'failed' });
  });

  test('takeover invalidates the former assignee and in-flight agent decisions', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'new' } });
    const action = { row, actorId: manager, canTakeOver: true };
    const input = { revision: 1, key: 'approval', verdict: 'approve' as const };
    await actOnWork({ ...action, input: { revision: 1, key: 'takeover', verdict: 'takeover' } });
    await expect(actOnWork({ ...action, actorId: reviewerId, input })).rejects.toMatchObject({ status: 403 });
    await expect(actOnWork({ ...action, agentId: 'reviewer', input })).rejects.toMatchObject({ status: 409 });
    const approved = await actOnWork({ ...action, input });
    expect(approved.status).toBe('approved');
    await expect(
      submitWork({
        ...submission,
        work: {
          ...submission.work,
          key: 'replace',
          review_item_id: row.reviewItemId,
          expected_revision: 1,
          files: [{ ...file, ref: 'b'.repeat(40) }],
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await actOnWork({ ...action, input })).metadata).toEqual(approved.metadata);
  });

  test('scheduled review overrides the human default, preserves merge checks and escalates to a person', async () => {
    const sessionId = crypto.randomUUID();
    const [project] = await db.select().from(projects).where(eq(projects.projectId, projectId));
    await db.insert(projectSessions).values({
      projectId,
      accountId,
      sessionId,
      branchName: sessionId,
      createdBy: reviewerId,
      agentName: 'studio',
      initiatorType: 'trigger',
      initiatorId: 'daily',
    });
    const check = () => checkMergeReview(project, sessionId, 'main', 'draft', file.ref);
    expect(await check()).toBeNull();
    await db.insert(agentProfiles).values({
      projectId,
      agentName: 'studio',
      reviewPolicy: {
        mode: 'human',
        workflows: {
          handsfree: { mode: 'automatic' },
          scheduled: { mode: 'agent', reviewer: 'unavailable' },
        },
      },
    });
    const { row } = await submitWork({
      ...submission,
      originSessionId: sessionId,
      work: { ...submission.work, key: 'scheduled' },
    });
    expect(await check()).toBe('A person needs to review this change.');
    await runWorkReview(row);
    const selectWorkflow = (initiatorId: string) =>
      db.update(projectSessions).set({ initiatorId }).where(eq(projectSessions.sessionId, sessionId));
    await db.update(agentProfiles).set({
      reviewPolicy: { workflows: { handsfree: { mode: 'automatic' }, scheduled: { mode: 'agent', reviewer: 'unavailable' } } },
    }).where(eq(agentProfiles.projectId, projectId));
    // A workflow-only edit leaves unrelated merges governed by their prior policy.
    expect(await check()).toBeNull();
    await selectWorkflow('handsfree');
    expect(await check()).toBeNull();
    await runWorkReview(row);
    const read = async () =>
      (await db.select().from(reviewItems).where(eq(reviewItems.reviewItemId, row.reviewItemId)))[0];
    expect((await read()).metadata).toEqual(row.metadata);
    await selectWorkflow('scheduled');
    await runWorkReview(row);
    await runWorkReview(row);
    const escalated = await read();
    expect(escalated.status).toBe('needs_you');
    const work = escalated.metadata!.work as ReviewWork;
    expect(work.reviewer_id).toBe(reviewerId);
    expect(work.events).toHaveLength(2);
    expect(work.events[1]).toMatchObject({ kind: 'escalate', agent_id: 'unavailable' });
    expect(
      await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId)),
    ).toHaveLength(0);
  });

  test('a reviewer hands the decision to an agent, and only they can', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'to-agent' } });
    const input = { key: 'hand-over', revision: 1, verdict: 'assign_agent' as const, reviewer_agent: 'editor' };
    const eligibleAgent = { id: 'editor', name: 'Editor' };
    const hand = { row, actorId: reviewerId, canTakeOver: false, input };
    await expect(actOnWork({ ...hand, eligibleAgent: null })).rejects.toMatchObject({ status: 403 });
    await expect(actOnWork({ ...hand, eligibleAgent, actorId: crypto.randomUUID() })).rejects.toMatchObject({ status: 403 });
    await expect(actOnWork({ ...hand, eligibleAgent, agentId: 'studio' })).rejects.toMatchObject({ status: 403 });
    const asked = await actOnWork({ ...hand, eligibleAgent });
    expect(asked.status).toBe('needs_you');
    expect(asked.metadata!.work).toMatchObject({ reviewer_id: reviewerId, agent_reviewer: { ...eligibleAgent, decides: true } });
    // It could not check the work: the person is asked, and the agent is off it.
    const back = await actOnWork({ row: asked, actorId: reviewerId, agentId: 'editor', agentName: 'Editor', canTakeOver: false, input: { key: 'r1', revision: 1, verdict: 'escalate', feedback: 'Please look yourself.' } });
    expect((back.metadata!.work as ReviewWork).agent_reviewer).toBeUndefined();
    await expect(
      actOnWork({ row: back, actorId: reviewerId, agentId: 'editor', agentName: 'Editor', canTakeOver: false, input: { key: 'r2', revision: 1, verdict: 'approve' } }),
    ).rejects.toMatchObject({ status: 409 });
    // Asked again, it may answer again.
    const again = await actOnWork({ ...hand, row: back, eligibleAgent, input: { ...input, key: 'hand-over-2' } });
    const approved = await actOnWork({ row: again, actorId: reviewerId, agentId: 'editor', agentName: 'Editor', canTakeOver: false, input: { key: 'r3', revision: 1, verdict: 'approve', feedback: 'Correct.' } });
    expect(approved.status).toBe('approved');
    expect((approved.metadata!.work as ReviewWork).events.at(-1)).toMatchObject({ kind: 'approve', agent_name: 'Editor' });
  });

  test('a late verdict from an agent that was replaced changes nothing', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'replaced-agent' } });
    const hand = (key: string, id: string, from = row) =>
      actOnWork({
        row: from, actorId: reviewerId, canTakeOver: false, eligibleAgent: { id, name: id },
        input: { key, revision: 1, verdict: 'assign_agent', reviewer_agent: id },
      });
    const first = await hand('hand-a', 'agent-a');
    const second = await hand('hand-b', 'agent-b', first);
    const answer = (from: typeof row, id: string) =>
      actOnWork({ row: from, actorId: reviewerId, agentId: id, agentName: id, canTakeOver: false, input: { key: `by-${id}`, revision: 1, verdict: 'approve' } });
    await expect(answer(first, 'agent-a')).rejects.toMatchObject({ status: 409 });
    expect((await answer(second, 'agent-b')).status).toBe('approved');
  });

  test('a request for changes carries every note since the last one, a checking agent\'s included, and names an agent that answers', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'notes-1' } });
    const person = { actorId: reviewerId, canTakeOver: false };
    const checker = { ...person, agentId: 'checker', agentName: 'Checker' };
    await actOnWork({ ...person, row, input: { key: 'n1', revision: 1, verdict: 'comment', feedback: 'Warmer colours' } });
    await actOnWork({ ...checker, row, input: { key: 'n2', revision: 1, verdict: 'comment', feedback: 'The sum is wrong' } });
    await actOnWork({ ...person, agentId: 'Editor', agentName: 'Editor', row, input: { key: 'n3', revision: 1, verdict: 'comment', feedback: 'My own answer' } });
    // Replaced before anybody decided it.
    const { row: second } = await submitWork({ ...submission, work: { ...submission.work, key: 'notes-2', review_item_id: row.reviewItemId, expected_revision: 1 } });
    await actOnWork({ ...checker, row: second, input: { key: 'n4', revision: 2, verdict: 'changes', feedback: 'Fix both' } });
    const [command] = await db
      .select({ payload: sessionLifecycleCommands.payload })
      .from(sessionLifecycleCommands)
      .where(sql`${sessionLifecycleCommands.projectId} = ${projectId} and ${sessionLifecycleCommands.payload}::text like '%Fix both%'`);
    const text = JSON.stringify(command);
    expect(text).toContain('Changes requested by Checker on');
    expect(text).toContain('- version 1: Warmer colours');
    expect(text).toContain('- version 1, Checker: The sum is wrong');
    expect(text).not.toContain('My own answer');
  });

  const setFlag = (on: boolean) =>
    db.update(projects).set({ metadata: on ? { experimental: { review_outcome: true } } : {} }).where(eq(projects.projectId, projectId));

  test('the same files still in review are refused as a second review', async () => {
    const files = [{ path: 'one.md', ref: 'a'.repeat(40) }];
    const first = { ...submission, oneReviewPerWork: true, work: { ...submission.work, key: 'one-1', files } };
    const { row } = await submitWork(first);
    const second = { ...first, work: { ...first.work, key: 'one-2', files: [{ path: 'one.md', ref: 'b'.repeat(40) }] } };
    await expect(submitWork(second)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(row.reviewItemId) });
    // A retry of the first is still the first, a new version is taken, and other files are other work.
    expect((await submitWork(first)).created).toBe(false);
    expect((await submitWork({ ...second, work: { ...second.work, review_item_id: row.reviewItemId, expected_revision: 1 } })).created).toBe(true);
    expect((await submitWork({ ...second, work: { ...second.work, key: 'one-3', files: [{ path: 'two.md', ref: 'b'.repeat(40) }] } })).created).toBe(true);
  });

  test('an answer whose delivery failed is sent again once, by the reviewer only', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'resend' } });
    const sent = await actOnWork({ row, actorId: reviewerId, canTakeOver: false, input: { key: 'rs', revision: 1, verdict: 'changes', feedback: 'Shorter' } });
    const key = `review-work:${(sent.metadata!.work as ReviewWork).events.at(-1)!.id}`;
    const command = eq(sessionLifecycleCommands.idempotencyKey, key);
    const state = async () => (await db.select().from(sessionLifecycleCommands).where(command))[0]!;
    await db.update(sessionLifecycleCommands).set({ status: 'succeeded' }).where(command);
    await expect(resendAnswer(sent, reviewerId, 1)).rejects.toMatchObject({ status: 409 });
    await db.update(sessionLifecycleCommands).set({ status: 'dead_lettered', attempts: 5, lastError: 'gone' }).where(command);
    await expect(resendAnswer(sent, manager, 1)).rejects.toMatchObject({ status: 403 });
    expect((await state()).status).toBe('dead_lettered');
    await resendAnswer(sent, reviewerId, 1);
    expect((await state()).status).not.toBe('dead_lettered');
    expect((await db.select().from(sessionLifecycleCommands).where(command))).toHaveLength(1);
  });

  test('a check a restart cut off runs again; an answered, new or old one does not', async () => {
    await setFlag(true);
    const minutes = 60_000;
    const { row } = await submitWork({ ...submission, agentReviewer: { id: 'checker', name: 'Checker', decides: false }, work: { ...submission.work, key: 'cut-off' } });
    // Nobody asked an agent about this one: it is never checked, only told about.
    const { row: plain } = await submitWork({ ...submission, work: { ...submission.work, key: 'no-agent' } });
    const ran: string[] = [];
    const told: string[] = [];
    const tick = async (after: number) => {
      ran.length = 0;
      await runReviewAgentChecksTick(Date.now() + after, async (item) => void ran.push(item.reviewItemId), async (id) => void told.push(id));
      return ran.includes(row.reviewItemId);
    };
    expect(await tick(1 * minutes)).toBe(false);
    expect(await tick(6 * minutes)).toBe(true);
    expect(ran).not.toContain(plain.reviewItemId);
    expect(told).toContain(plain.reviewItemId);
    expect(await tick(90 * minutes)).toBe(false);
    // The author's own reply is not the check's answer.
    const reply = { row, actorId: reviewerId, canTakeOver: false };
    await actOnWork({ ...reply, agentId: 'Editor', agentName: 'Editor', input: { key: 'own', revision: 1, verdict: 'comment', feedback: 'Done' } });
    expect(await tick(6 * minutes)).toBe(true);
    await setFlag(false);
    expect(await tick(6 * minutes)).toBe(false);
    await setFlag(true);
    await actOnWork({ ...reply, agentId: 'checker', agentName: 'Checker', input: { key: 'ans', revision: 1, verdict: 'comment', feedback: 'Fine' } });
    expect(await tick(6 * minutes)).toBe(false);
    await setFlag(false);
  });

  test('the reviewer is told once per version and handoff, and the notice closes with the review', async () => {
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'tell' } });
    const sent: { dedupeKey?: string | null; recipients: readonly string[]; body?: string }[] = [];
    const tell = () => tellReviewer(row.reviewItemId, async (input) => void sent.push(input));
    await tell();
    expect(sent).toHaveLength(0);
    await setFlag(true);
    await db.insert(accountMemberships).values({ accountId, userId: reviewerId });
    const [owner] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(eq(iamRoles.key, 'owner'), eq(iamRoles.scopeType, 'account'), isNull(iamRoles.accountId)));
    await db.insert(roleAssignments).values({ accountId, principalType: 'user', principalId: reviewerId, roleId: owner!.roleId, scopeType: 'account' });
    expect(await tell()).toEqual([reviewerId]);
    await tell();
    expect(sent[0]!.dedupeKey).toBe(sent[1]!.dedupeKey!);
    const closed = async (dedupeKey: string) =>
      (await resolvedAskNotifications([{ notificationId: 'n', kind: 'permission', sessionId: originSessionId, dedupeKey }])).has('n');
    expect(await closed(sent[0]!.dedupeKey!)).toBe(false);
    const person = { row, actorId: reviewerId, canTakeOver: false };
    await actOnWork({ ...person, agentId: 'checker', agentName: 'Checker', input: { key: 'esc', revision: 1, verdict: 'escalate', feedback: 'You decide' } });
    await tell();
    expect(sent[2]).toMatchObject({ body: 'The checking agent needs you to decide' });
    expect(sent[2]!.dedupeKey).not.toBe(sent[0]!.dedupeKey);
    await actOnWork({ ...person, input: { key: 'done', revision: 1, verdict: 'approve' } });
    expect(await tell()).toEqual([]);
    expect(await closed(sent[2]!.dedupeKey!)).toBe(true);
    await setFlag(false);
  });

  test('once a person took the review over, a new version names no agent as checking it', async () => {
    const editor = { id: 'editor', name: 'Editor', decides: false };
    const { row } = await submitWork({ ...submission, work: { ...submission.work, key: 'held-1' } });
    const taken = await actOnWork({ row, actorId: manager, canTakeOver: true, input: { key: 't', revision: 1, verdict: 'takeover' } });
    await actOnWork({ row: taken, actorId: manager, canTakeOver: false, input: { key: 'c', revision: 1, verdict: 'changes', feedback: 'Shorter' } });
    const { row: next } = await submitWork({
      ...submission, agentReviewer: editor,
      work: { ...submission.work, key: 'held-2', review_item_id: row.reviewItemId, expected_revision: 1, reviewer_agent: 'editor' },
    });
    expect((next.metadata!.work as ReviewWork).agent_reviewer).toBeUndefined();
  });

  test('an agent the author names only checks, keeps its place for the next version, and leaves once it said its note', async () => {
    const editor = { id: 'editor', name: 'Editor', decides: false };
    const { row } = await submitWork({ ...submission, agentReviewer: editor, work: { ...submission.work, key: 'checked', reviewer_agent: 'editor' } });
    const agent = { actorId: reviewerId, agentId: 'editor', agentName: 'Editor', canTakeOver: false };
    const sent = await actOnWork({ ...agent, row, input: { key: 'c1', revision: 1, verdict: 'changes', feedback: 'Fix the price.' } });
    expect(sent.status).toBe('waiting');
    const { row: second } = await submitWork({
      ...submission,
      work: { ...submission.work, key: 'checked-2', review_item_id: row.reviewItemId, expected_revision: 1 },
    });
    expect((second.metadata!.work as ReviewWork).agent_reviewer).toEqual(editor);
    const noted = await actOnWork({ ...agent, row: second, input: { key: 'c2', revision: 2, verdict: 'comment', feedback: 'The price is right now.' } });
    expect(noted.status).toBe('needs_you');
    expect((noted.metadata!.work as ReviewWork).agent_reviewer).toBeUndefined();
  });

  test('every artifact revision gates details, discussion, action lookup, lists, summaries and Needs you', async () => {
    const first = await submitWork({ ...submission, work: { ...submission.work, key: 'scope' } });
    const id = first.row.reviewItemId;
    const caller = async () => viewer(reviewerId);
    const scope = async (ref: string | null) => ({
      ...full,
      workWhere: await scopedWorkWhere(
        projectId,
        full,
        async () => (at) => ({
          isDenied: (path) => at === ref && path === file.path,
        }),
        id,
      ),
    });
    const stale = await scope(null);
    expect((await getReviewItemById(id, projectId, stale))?.reviewItemId).toBe(id);
    await actOnWork({
      row: first.row,
      actorId: reviewerId,
      canTakeOver: false,
      input: { revision: 1, key: 'correction', verdict: 'changes', feedback: 'Review the first scene.' },
    });
    const replacement = { ...file, ref: 'c'.repeat(40) };
    const second = await submitWork({
      ...submission,
      work: { ...submission.work, key: 'scope-next', expected_revision: 1, review_item_id: id, files: [replacement] },
    });
    expect(await getReviewItemById(id, projectId, stale)).toBeNull();
    const visible = await scope(null);
    const before = await reviewSummary(projectId, caller, visible);
    const needs = (reviewView: typeof visible) =>
      ({
        projectId,
        approvalCaller: caller,
        reviewAct: true,
        reviewView,
      }) as unknown as NeedsYouCaller;
    expect((await readOpenReview(needs(visible))).some((item) => item.id === 'review:' + id)).toBe(true);
    for (const view of [await scope(file.ref), await scope(replacement.ref), { ...full, workWhere: sql`false` }]) {
      expect(await getReviewItemById(id, projectId, view)).toBeNull();
      expect(await getInboxItem(projectId, id, caller, view)).toBeNull();
      expect(
        (await listInboxItems(projectId, {}, caller, view)).items.some((item) => item.review_item_id === id),
      ).toBe(false);
      expect((await reviewSummary(projectId, caller, view)).needs_you_total).toBe(before.needs_you_total - 1);
      expect((await readOpenReview(needs(view))).some((item) => item.id === 'review:' + id)).toBe(false);
    }
    await actOnWork({
      row: second.row,
      actorId: reviewerId,
      canTakeOver: false,
      input: {
        key: 'accept',
        revision: 2,
        verdict: 'approve',
      },
    });
    const hidden = await scope(file.ref);
    expect((await readResolvedReview(needs(hidden), new Date(0))).some((item) => item.id === 'review:' + id)).toBe(
      false,
    );
    expect((await readResolvedReview(needs(visible), new Date(0))).some((item) => item.id === 'review:' + id)).toBe(
      true,
    );
  });
});

test('a deleted session leaves no pending output in Review or its count', async () => {
  const id = crypto.randomUUID();
  await db.insert(projectSessions).values({ accountId, projectId, sessionId: id, branchName: id, createdBy: reviewerId });
  const caller = async () => viewer(reviewerId);
  const before = await reviewSummary(projectId, caller, full);
  const { row } = await submitWork({ ...submission, originSessionId: id, work: { ...submission.work, key: 'retire' } });
  expect((await reviewSummary(projectId, caller, full)).needs_you_total).toBe(before.needs_you_total + 1);
  await db.update(projectSessions).set({ metadata: { deletedAt: new Date().toISOString() } }).where(eq(projectSessions.sessionId, id));
  expect((await reviewSummary(projectId, caller, full)).needs_you_total).toBe(before.needs_you_total);
  expect(await getInboxItem(projectId, row.reviewItemId, caller, full)).toBeNull();
  expect((await listInboxItems(projectId, {}, caller, full)).items.some(item => item.review_item_id === row.reviewItemId)).toBe(false);
  // It can still be closed by its reviewer, and nothing is sent. A request for changes has nobody to answer it.
  const closing = { userId: reviewerId };
  expect((await getReviewItemById(row.reviewItemId, projectId, full, closing))?.reviewItemId).toBe(row.reviewItemId);
  const action = { row, actorId: reviewerId, canTakeOver: false };
  await expect(actOnWork({ ...action, input: { revision: 1, key: 'late-changes', verdict: 'changes', feedback: 'Again' } })).rejects.toMatchObject({ status: 409 });
  const closed = await actOnWork({ ...action, input: { revision: 1, key: 'close', verdict: 'reject' } });
  expect(closed.status).toBe('rejected');
  expect((closed.metadata!.work as ReviewWork).events.at(-1)).not.toHaveProperty('delivery');
  expect(await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, id))).toHaveLength(0);
});
