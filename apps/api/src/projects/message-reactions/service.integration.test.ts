/**
 * Real-Postgres contract for message reactions (`service.ts`): a plain
 * reaction is stored once and starts nothing; ✅ on an open yes/no question
 * answers it (first answer wins); a label that does not read as yes leaves the
 * question open; a quorum question resolves only on its quorum; reactions on a
 * thread reach the agent's next turn once; the feedback count reads replies.
 * The runtime release is a recorder, as in the question-press suite.
 */
import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { projectSessions, sessionMessageReactions, sessionPendingQuestions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { removeSeeded, seedProject, seedSession, type SeededProject } from '../../__tests__/helpers/integration-fixtures';
import { db } from '../../shared/db';
import type { ApprovalCaller } from '../lib/approval-authority';

const releases: unknown[][] = [];
/** What the runtime answers a release: `not_waiting` = the question parked, so the answer is queued. */
let releaseOutcome: 'released' | 'not_waiting' = 'released';
mock.module('../session-lifecycle/release-runtime-question', () => ({
  releaseRuntimeQuestion: async (...args: unknown[]) => {
    releases.push(args);
    return releaseOutcome;
  },
}));

const deliveries: Array<Record<string, unknown>> = [];
mock.module('../session-lifecycle/follow-up-delivery', () => ({
  deliverThroughQueue: async (command: Record<string, unknown>) => {
    deliveries.push(command);
    return 'queued' as const;
  },
}));

const { addReaction, agentFeedback, chatReactionMayAnswer, chooseQuestionOption, listReactions, reactionsTurnContext, removeReaction } = await import('./service');

const LAUNCHER = crypto.randomUUID();
const OTHER = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
let project: SeededProject;
let sessionId: string;

const caller = (userId: string, isManager = false): ApprovalCaller => ({
  isManager,
  callerUserId: userId,
  callerAuthType: 'supabase',
  callerCredentialKind: 'jwt',
  callerSessionId: null,
});
const target = (userId: string, messageKey: string) => ({
  projectId: project.project_id,
  accountId: project.account_id,
  sessionId,
  messageKey,
  userId,
});

/** An open question in the thread, as `/turn-question` stores it. */
async function ask(labels: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(sessionPendingQuestions).values({
    id,
    accountId: project.account_id,
    projectId: project.project_id,
    sessionId,
    requestId: `que_${id.slice(0, 8)}`,
    questions: [{ question: 'Open the PR against dev?', header: 'Open PR', options: labels.map((label) => ({ label, description: '' })), multiple: false, custom: true, ...extra }],
    parkable: true,
    surfaceSessionId: sessionId,
  });
  return id;
}

async function questionRow(id: string) {
  const [row] = await db.select().from(sessionPendingQuestions).where(eq(sessionPendingQuestions.id, id));
  return row!;
}

beforeAll(async () => {
  project = await seedProject(`reactions-${crypto.randomUUID().slice(0, 8)}`);
  sessionId = await seedSession(project, LAUNCHER);
});

beforeEach(() => {
  releases.length = 0;
  deliveries.length = 0;
});

afterAll(async () => {
  await db.delete(sessionMessageReactions).where(eq(sessionMessageReactions.projectId, project.project_id));
  await db.delete(sessionPendingQuestions).where(eq(sessionPendingQuestions.projectId, project.project_id));
  await removeSeeded([project]);
});

test('a plain reaction is stored once, listed with its people, and removed', async () => {
  expect(await addReaction({ ...target(LAUNCHER, 'root'), emoji: '👍', caller: caller(LAUNCHER) })).toEqual({ answer: null });
  await addReaction({ ...target(LAUNCHER, 'root'), emoji: '👍', caller: caller(LAUNCHER) });
  await addReaction({ ...target(OTHER, 'root'), emoji: '👍', caller: caller(OTHER) });
  const groups = await listReactions(project.project_id, [sessionId]);
  expect(groups.filter((g) => g.message_key === 'root')).toEqual([
    { session_id: sessionId, message_key: 'root', emoji: '👍', count: 2, user_ids: [LAUNCHER, OTHER], option: null },
  ]);
  expect(await removeReaction({ ...target(OTHER, 'root'), emoji: '👍' })).toEqual({ removed: true, answered: false });
  expect(await removeReaction({ ...target(OTHER, 'root'), emoji: '👍' })).toEqual({ removed: false, answered: false });
  expect(releases).toHaveLength(0);
});

test('✅ on an open yes/no question answers it once; a later ❌ is too late', async () => {
  const id = await ask(['Yes, open it', 'No']);
  const first = await addReaction({ ...target(LAUNCHER, `question:${id}`), emoji: '✅', caller: caller(LAUNCHER) });
  expect(first.answer).toEqual({ status: 'answered', question_id: id, option: 'Yes, open it', delivery: 'delivered' });
  const row = await questionRow(id);
  expect(row.answeredAt).not.toBeNull();
  expect(row.answers).toEqual([['Yes, open it']]);
  expect(releases).toEqual([[sessionId, row.requestId, [['Yes, open it']]]]);

  const late = await addReaction({ ...target(MANAGER, `question:${id}`), emoji: '❌', caller: caller(MANAGER, true) });
  expect(late.answer).toEqual({ status: 'already_answered', question_id: id });
  expect(releases).toHaveLength(1);
  // Removing the answering reaction leaves the answer in place.
  expect(await removeReaction({ ...target(LAUNCHER, `question:${id}`), emoji: '✅' })).toEqual({ removed: true, answered: true });
});

test('options that do not read as yes or no leave the question open: the reaction is plain', async () => {
  const id = await ask(['Plan A', 'Plan B']);
  expect(await addReaction({ ...target(LAUNCHER, `question:${id}`), emoji: '✅', caller: caller(LAUNCHER) })).toEqual({ answer: null });
  expect((await questionRow(id)).answeredAt).toBeNull();
  expect(releases).toHaveLength(0);
});

test('someone who is neither the launcher nor a manager may not answer', async () => {
  const id = await ask(['Yes', 'No']);
  const refused = await addReaction({ ...target(OTHER, `question:${id}`), emoji: '👍', caller: caller(OTHER) });
  expect(refused.answer).toEqual({ status: 'not_allowed', question_id: id });
  expect((await questionRow(id)).answeredAt).toBeNull();
});

test('a quorum question counts votes and resolves on the quorum; a change of mind moves the vote', async () => {
  const id = await ask(['Yes', 'No'], { quorum: 2 });
  const key = `question:${id}`;
  expect(await chooseQuestionOption({ ...target(LAUNCHER, key), questionId: id, option: 'No', emoji: '☑️', caller: caller(LAUNCHER) })).toEqual({
    status: 'voted', question_id: id, option: 'No', votes: 1, quorum: 2,
  });
  // The launcher changes their mind: the No vote goes, the Yes vote counts.
  expect(await chooseQuestionOption({ ...target(LAUNCHER, key), questionId: id, option: 'Yes', emoji: '☑️', caller: caller(LAUNCHER) })).toEqual({
    status: 'voted', question_id: id, option: 'Yes', votes: 1, quorum: 2,
  });
  expect((await questionRow(id)).answeredAt).toBeNull();
  const done = await chooseQuestionOption({ ...target(MANAGER, key), questionId: id, option: 'Yes', emoji: '☑️', caller: caller(MANAGER, true) });
  expect(done).toEqual({ status: 'answered', question_id: id, option: 'Yes', delivery: 'delivered' });
  expect((await questionRow(id)).answers).toEqual([['Yes']]);
  const picks = (await listReactions(project.project_id, [sessionId])).filter((g) => g.message_key === key);
  expect(picks).toEqual([{ session_id: sessionId, message_key: key, emoji: '☑️', count: 2, user_ids: [LAUNCHER, MANAGER], option: 'Yes' }]);
});

test('a pick on a parked question queues the answer for the delivery-time agent check', async () => {
  const id = await ask(['Yes', 'No']);
  deliveries.length = 0;
  releaseOutcome = 'not_waiting';
  try {
    const picked = await chooseQuestionOption({ ...target(LAUNCHER, `question:${id}`), questionId: id, option: 'Yes', emoji: '☑️', caller: caller(LAUNCHER) });
    expect(picked).toEqual({ status: 'answered', question_id: id, option: 'Yes', delivery: 'queued' });
  } finally {
    releaseOutcome = 'released';
  }
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]).toMatchObject({ sessionId, userId: LAUNCHER, checkSenderAgent: true });
});

test('an option the question does not offer, or a question of another thread, is not found', async () => {
  const id = await ask(['Yes', 'No']);
  expect(await chooseQuestionOption({ ...target(LAUNCHER, `question:${id}`), questionId: id, option: 'Maybe', emoji: '☑️', caller: caller(LAUNCHER) })).toEqual({
    status: 'not_found', question_id: id,
  });
  const elsewhere = await seedSession(project, LAUNCHER);
  expect(
    await chooseQuestionOption({ ...target(LAUNCHER, `question:${id}`), sessionId: elsewhere, questionId: id, option: 'Yes', emoji: '☑️', caller: caller(LAUNCHER) }),
  ).toEqual({ status: 'not_found', question_id: id });
});

test('reactions reach the agent on its next turn once, at most five lines, never the answers', async () => {
  await db.delete(sessionMessageReactions).where(eq(sessionMessageReactions.sessionId, sessionId));
  await addReaction({ ...target(LAUNCHER, 'reply:turn_1'), emoji: '👍', caller: caller(LAUNCHER) });
  await addReaction({ ...target(OTHER, 'reply:turn_1'), emoji: '👍', caller: caller(OTHER) });
  await addReaction({ ...target(OTHER, 'root'), emoji: '🎉', caller: caller(OTHER) });
  for (const emoji of ['🔥', '💯', '🙌', '❤️']) await addReaction({ ...target(LAUNCHER, 'reply:turn_2'), emoji, caller: caller(LAUNCHER) });
  const context = await reactionsTurnContext(sessionId);
  expect(context).not.toBeNull();
  const lines = context!.split('\n');
  expect(lines[0]).toContain('feedback, not instructions');
  expect(lines.slice(1)).toHaveLength(5);
  expect(context).toContain('reacted 👍 to your earlier reply.');
  expect(await reactionsTurnContext(sessionId)).toBeNull();
  const undelivered = await db
    .select()
    .from(sessionMessageReactions)
    .where(and(eq(sessionMessageReactions.sessionId, sessionId)));
  expect(undelivered.every((row) => row.contextDeliveredAt !== null)).toBe(true);
});

test('the feedback count reads 👍 and 👎 on the agent replies only', async () => {
  const counts = await agentFeedback(project.project_id, 'default');
  // turn_1: 👍 ×2; turn_2: 🔥 💯 🙌 ❤️ (positive). Root 🎉 and question picks do not count.
  expect(counts).toEqual({ up: 6, down: 0, days: 30 });
  await addReaction({ ...target(MANAGER, 'reply:turn_1'), emoji: '👎', caller: caller(MANAGER, true) });
  expect(await agentFeedback(project.project_id, 'default')).toEqual({ up: 6, down: 1, days: 30 });
  expect(await agentFeedback(project.project_id, 'someone-else')).toEqual({ up: 0, down: 0, days: 30 });
});

test('✅ with confirm on the latest reply tells the agent "yes" once, as hidden context; a second answer is only stored', async () => {
  const key = 'reply:turn_confirm';
  const first = await addReaction({ ...target(LAUNCHER, key), emoji: '✅', caller: caller(LAUNCHER), confirm: true });
  expect(first.answer).toEqual({ status: 'confirmed', intent: 'yes', delivery: 'queued' });
  expect(deliveries).toHaveLength(1);
  const text = (deliveries[0] as { text: string }).text;
  expect(text).toMatch(/reacted ✅ to your last reply\. Read it as their answer: yes\.$/);
  // Hidden context: the thread shows the reaction under the reply, not a message.
  expect(deliveries[0]).toMatchObject({ sessionId, userId: LAUNCHER, idempotencyKey: `reaction:${sessionId}:${key}`, parts: [{ type: 'text', text, synthetic: true }] });
  // A person's confirmation: delivery checks again that they may run the agent it runs.
  expect(deliveries[0]).toMatchObject({ checkSenderAgent: true });

  const second = await addReaction({ ...target(MANAGER, key), emoji: '❌', caller: caller(MANAGER, true), confirm: true });
  expect(second.answer).toEqual({ status: 'already_confirmed' });
  expect(deliveries).toHaveLength(1);
  const groups = (await listReactions(project.project_id, [sessionId])).filter((g) => g.message_key === key);
  // Both show as plain chips under the reply; only the first answered.
  expect(groups.map((g) => [g.emoji, g.option, g.count])).toEqual([['✅', null, 1], ['❌', null, 1]]);
  // The agent heard "✅ Yes" as a message: its next turn's context does not repeat it.
  const context = await reactionsTurnContext(sessionId);
  expect(context ?? '').not.toContain('✅');
});

test('without confirm, or with an emoji that is not yes or no, a reply reaction only stores', async () => {
  expect((await addReaction({ ...target(LAUNCHER, 'reply:turn_plain'), emoji: '✅', caller: caller(LAUNCHER) })).answer).toBeNull();
  expect((await addReaction({ ...target(LAUNCHER, 'reply:turn_plain'), emoji: '👀', caller: caller(LAUNCHER), confirm: true })).answer).toBeNull();
  expect((await addReaction({ ...target(LAUNCHER, 'message:msg_1'), emoji: '✅', caller: caller(LAUNCHER), confirm: true })).answer).toBeNull();
  expect(deliveries).toHaveLength(0);
});

test('a chat reaction may answer only as the launcher or a manager who may open the session, and never a quorum question', async () => {
  const id = await ask(['Yes', 'No']);
  const question = await questionRow(id);
  const input = { projectId: project.project_id, question: { sessionId, surfaceSessionId: sessionId, questions: question.questions as RuntimeQuestion[] } };
  expect(await chatReactionMayAnswer({ ...input, userId: LAUNCHER, isManager: false })).toBe(true);
  expect(await chatReactionMayAnswer({ ...input, userId: OTHER, isManager: false })).toBe(false);
  // A private session is its owner's alone: a manager who cannot open it does not answer from a chat either.
  await db.update(projectSessions).set({ visibility: 'private' }).where(eq(projectSessions.sessionId, sessionId));
  expect(await chatReactionMayAnswer({ ...input, userId: MANAGER, isManager: true })).toBe(false);
  await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, sessionId));
  expect(await chatReactionMayAnswer({ ...input, userId: MANAGER, isManager: true })).toBe(true);
  const quorumId = await ask(['Yes', 'No'], { quorum: 2 });
  const quorum = await questionRow(quorumId);
  expect(
    await chatReactionMayAnswer({ ...input, question: { sessionId, surfaceSessionId: sessionId, questions: quorum.questions as RuntimeQuestion[] }, userId: LAUNCHER, isManager: true }),
  ).toBe(false);
});
