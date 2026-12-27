import { createHash } from 'node:crypto';
import { slackAgentPersona } from './persona';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { chatEventDedup, chatTurnStreams, projectSessions } from '@kortix/db';
import { db } from '../../shared/db';
import { registerSessionFailureNotifier } from '../../shared/session-failure-notifier';
import { config } from '../../config';
import { sessionWebUrl, slackChannelIsDm } from './util';
import { markdownToMrkdwn, mrkdwnToRichTextElements, slackMentionsAsText, unlabelledMentionIds } from './mrkdwn';
import { slackUserNames } from './labels';
import { loadSlackTokenForProject } from '../install-store';
import { logger } from '../../lib/logger';
import type { SlackPersona } from '../slack-api';
import {
  addReaction,
  joinChannel,
  postBlocksResult,
  postMessage,
  removeReaction,
  setAssistantStatus,
  startStream,
  stopStream,
  threadMessages,
  updateBlocks,
  updateBlocksResult,
  type SlackThreadMessage,
  type StreamTaskChunk,
} from '../slack-api';
import { SLACK_LIMITS, renderAnswerBlocks, type SlackBlock } from './answer-blocks';
import { fallbackTextFromBlocks, isSlackBlockRejection, plainTextOfBlocks, sanitizeAgentBlocks } from './agent-blocks';
import { STREAM_TTL_MS, WORKING_EMOJI } from './app';
import { claimExpiringKey } from './dedup';
import { SLACK_STOP_ACTION, SLACK_SWITCH_AGENT_ACTION } from './stop-action';
import { classifyTurnError, type TurnErrorInfo } from './errors';
import type { SlackEvent, LiveTurn } from './types';

export function rowToHandle(row: typeof chatTurnStreams.$inferSelect, token: string): LiveTurn {
  return {
    channel: row.channel,
    ts: row.messageTs ?? '',
    token,
    triggerTs: row.triggerTs,
    steps: (row.steps as StreamTaskChunk[]) ?? [],
    expiry: new Date(row.expiresAt).getTime(),
    finalized: row.finalized,
    projectId: row.projectId,
    sessionId: row.sessionId,
    teamId: row.teamId,
    originatingEvent: row.originatingEvent as SlackEvent,
    promptKey: (row.originatingEvent as { promptKey?: string } | null)?.promptKey,
  };
}

/**
 * Hydrate a DB row into a usable handle (loads the bot token for its project).
 *
 * `expires_at` IS NOT A REAPER HERE. It used to delete the row and return null
 * the moment it passed, and `STREAM_TTL_MS` is 15 minutes that ONLY a `slack
 * step` refreshes (see relayTurnStep) — the agent's own work refreshes nothing.
 * So a run that thought for 16 minutes, or sat in one long install, silently
 * lost its stream: every later step AND the final `slack send` found no row and
 * were dropped, leaving the thread frozen on one stale step while the agent
 * worked on.
 *
 * PROD 2026-09-05, one session (Slack thread <thread_ts> in
 * <channel_id>). `slack step` at 12:54:42, next at 13:19:22 — a 24m40s gap — so
 * the row was reaped at 13:09:42 and the following five steps plus the answer
 * went nowhere while the agent ran two more hours. The agent noticed the silence
 * and started its own `while sleep 200; do slack step` keepalive at 13:37; by
 * then there was nothing left to keep alive. Three incident threads that week
 * died the same way and read in Slack as
 * "Kortix ignored the incident".
 *
 * The GC sweep below is the reaper, and the honest one: it is keyed on
 * `updated_at` (30 minutes with no relay at all), it spares any turn the
 * runtime still holds, and it POSTS before it deletes.
 * Reaping here raced that sweep and won silently. `expires_at` stays written for
 * bookkeeping and its index; nothing reads it as authority any more.
 */
export async function loadTurn(sessionId: string): Promise<LiveTurn | null> {
  if (!sessionId) return null;
  const [row] = await db
    .select()
    .from(chatTurnStreams)
    .where(eq(chatTurnStreams.sessionId, sessionId))
    .limit(1);
  // A row with a `channel_ref` belongs to another platform (Teams). Taken for a
  // Slack turn, the Slack post failed and the caller deleted the Teams row,
  // leaving its card spinning (session-failure-notifier.ts).
  if (!row || row.channelRef) return null;
  const token = await loadSlackTokenForProject(row.projectId);
  if (!token) return null;
  return rowToHandle(row, token);
}

/** Upsert the handle (minus the token) so the next relay — on any replica — sees it. */
export async function saveTurn(handle: LiveTurn): Promise<void> {
  if (!handle.sessionId) return;
  const values = {
    sessionId: handle.sessionId,
    projectId: handle.projectId,
    teamId: handle.teamId,
    channel: handle.channel,
    triggerTs: handle.triggerTs,
    messageTs: handle.ts || null,
    finalized: handle.finalized,
    steps: handle.steps,
    originatingEvent: { ...handle.originatingEvent, promptKey: handle.promptKey } as unknown,
    expiresAt: new Date(handle.expiry),
    updatedAt: new Date(),
  };
  await db
    .insert(chatTurnStreams)
    .values(values as typeof chatTurnStreams.$inferInsert)
    .onConflictDoUpdate({ target: chatTurnStreams.sessionId, set: values as Partial<typeof chatTurnStreams.$inferInsert> });
}

/** Match the exact Slack plan, not just its session, across an async finalization. */
function turnRow(sessionId: string, turn?: LiveTurn) {
  return and(
    eq(chatTurnStreams.sessionId, sessionId),
    turn && eq(chatTurnStreams.channel, turn.channel),
    turn && eq(chatTurnStreams.triggerTs, turn.triggerTs),
    turn && (turn.promptKey
      ? sql`${chatTurnStreams.originatingEvent}->>'promptKey' = ${turn.promptKey}`
      : sql`${chatTurnStreams.originatingEvent}->>'promptKey' IS NULL`),
  );
}

export async function deleteTurn(sessionId: string, turn?: LiveTurn): Promise<void> {
  if (!sessionId) return;
  await db.delete(chatTurnStreams).where(turnRow(sessionId, turn));
}

/**
 * Atomically claim a turn for finalization so it's closed exactly once — the
 * `slack send` answer relay, a late `session.idle`/`session.error` relay, and the
 * stale-turn GC sweep can all race. Returns true to the winner.
 */
export async function claimFinalize(sessionId: string, turn?: LiveTurn): Promise<boolean> {
  const rows = await db
    .update(chatTurnStreams)
    .set({ finalized: true, updatedAt: new Date() })
    .where(and(turnRow(sessionId, turn), eq(chatTurnStreams.finalized, false)))
    .returning({ sessionId: chatTurnStreams.sessionId });
  return rows.length > 0;
}

// Plan title shown while the turn runs; the finalize pass overwrites it with
// "Task complete" / "Run failed".
const LIVE_PLAN_TITLE = 'Working on it…';

// GC sweep — NOT the old streaming watchdog. There is no heartbeat and no Slack
// auto-fail to fight: the plan is a plain message we only ever chat.update, and
// an edited message never goes stale. This only (1) closes turns that went
// silent for 30 minutes AND that the runtime no longer holds — the sandbox died
// or the end relay was lost — and (2) GCs the inbound-event dedup table. Runs
// every 5 min (it's housekeeping, not a keep-alive); claimFinalize keeps it
// single-winner.
const STALE_AFTER_MS = 30 * 60 * 1000;

/** One pass of the stale-turn sweep. Exported for tests; the interval below runs it. */
export async function sweepStaleSlackTurns(): Promise<void> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - STALE_AFTER_MS);
  const stale = await db
    .select()
    .from(chatTurnStreams)
    // Teams rows carry a channelRef and have their own sweep (teams/turn.ts). They
    // must not fill this window, and the oldest rows go first so none starves.
    .where(and(eq(chatTurnStreams.finalized, false), lt(chatTurnStreams.updatedAt, cutoff), isNull(chatTurnStreams.channelRef)))
    .orderBy(asc(chatTurnStreams.updatedAt))
    .limit(50);
  try {
    for (const row of stale) {
      // Thirty minutes without a `slack step` is not proof of a dead run: a
      // build, a test suite, or a subagent posts nothing while it works. This
      // used to close the thread as "timed out" AND abort the runtime turn,
      // killing healthy work mid-run (prod 2026-09-25: one `slack step`, then
      // two subagents with model calls every minute, aborted at 30m56s). The
      // runtime's turn authority decides; a live run keeps its thread, touched
      // so it is not reconsidered for another 30 minutes.
      if (await runtimeStillWorking(row.sessionId)) {
        await db
          .update(chatTurnStreams)
          .set({ updatedAt: new Date() })
          .where(and(eq(chatTurnStreams.sessionId, row.sessionId), eq(chatTurnStreams.finalized, false)));
        continue;
      }
      if (!(await claimFinalize(row.sessionId, rowToHandle(row, '')))) continue;
      const token = await loadSlackTokenForProject(row.projectId);
      if (token) {
        // Last-resort close: the runtime holds no turn, yet no end relay reached
        // this thread in 30 minutes (the sandbox died, or the relay was lost).
        await finalizeTurn(rowToHandle(row, token), {
          error: ':warning: *This run ended without a reply.* Open the session to see how far it got.',
        });
      } else {
        // No token (app uninstalled / token rotated) → we can't post or clear
        // the ⏳. Reap the row anyway (below) and surface it so a dead install
        // is observable instead of silently dropping every turn.
        console.warn('[slack-webhook] gc: no Slack token for project — cannot finalize turn', {
          projectId: row.projectId,
          teamId: row.teamId,
          sessionId: row.sessionId,
        });
      }
      await deleteTurn(row.sessionId, rowToHandle(row, ''));
      await abortDeadRuntimeTurn(row.sessionId);
    }
  } finally {
    // The dedup table is bounded by this delete; a throw above must not skip it.
    await db.delete(chatEventDedup).where(lt(chatEventDedup.expiresAt, now));
  }
}


/**
 * Does the runtime's turn authority still hold a live turn for this session?
 * Unknown counts as no: a sweep that cannot tell must still close a thread
 * that would otherwise sit on ⏳ forever. Imported lazily for the same reason
 * as the abort below.
 */
async function runtimeStillWorking(sessionId: string): Promise<boolean> {
  try {
    const { sessionHoldsLiveTurn } = await import('../../projects/session-lifecycle/inbox-admission');
    return await sessionHoldsLiveTurn(sessionId);
  } catch {
    return false;
  }
}

export async function startTurn(
  projectId: string,
  teamId: string,
  event: SlackEvent,
  // firstStepTitle was the eager "Spinning up a sandbox" placeholder that
  // appeared in the plan block before the agent did anything. We no longer
  // pre-open the plan stream — the parameter stays for ABI but is ignored.
  _unusedFirstStepTitle?: string,
): Promise<LiveTurn | null> {
  if (!event.channel || !event.ts || !event.user) return null;
  const token = await loadSlackTokenForProject(projectId);
  if (!token) {
    // No bot token (app uninstalled / token rotated) → we can't even react. Log
    // it so a dead install is observable rather than the bot silently ignoring
    // every mention.
    console.warn('[slack-webhook] startTurn: no Slack token for project — cannot start turn', {
      projectId,
      teamId,
      channel: event.channel,
    });
    return null;
  }
  await joinChannel(token, event.channel);
  // The only eager feedback is a ⏳ reaction on the user's own message — a
  // lightweight "received, working on it" signal that lives ON their message,
  // not a standalone bot post. We deliberately DON'T post an "On it…" message:
  // a turn that ends without `slack send` (e.g. nothing worth replying to) then
  // leaves the thread untouched, and `session.idle` clears the reaction. The
  // plan stream is opened lazily on the first `slack step`; the final answer is
  // posted by `slack send`.
  await addReaction(token, event.channel, event.ts, WORKING_EMOJI);
  await showWorkingStatus(token, event, 'is working…');

  return {
    channel: event.channel,
    token,
    triggerTs: event.ts,
    expiry: Date.now() + STREAM_TTL_MS,
    finalized: false,
    projectId,
    sessionId: '',
    teamId,
    originatingEvent: event,
    ts: '',
    steps: [],
  };
}

/**
 * The DM assistant pane's own status line ("My Kortix is working…"). Only a
 * DM thread has one; a channel shows the ⏳ and the live plan instead.
 */
async function showWorkingStatus(token: string, event: SlackEvent, status: string): Promise<void> {
  const threadTs = event.thread_ts ?? event.ts;
  if (!event.channel || !threadTs || !slackChannelIsDm(event.channel)) return;
  await setAssistantStatus(token, event.channel, threadTs, status);
}

// Create the plan-checklist message on the first `slack step`. We open a native
// streaming message (so it's a plan-block-capable assistant message) and
// IMMEDIATELY close it, then only ever chat.update it. Because no stream is ever
// left open, Slack's 5-minute idle auto-fail ("Something went wrong") can never
// trigger — which is what let us delete the heartbeat + watchdog entirely. The
// native checklist look is unchanged.
export async function openPlanMessage(handle: LiveTurn, firstStep: StreamTaskChunk): Promise<boolean> {
  if (handle.ts) return true;
  const ev = handle.originatingEvent;
  const threadTs = ev.thread_ts ?? ev.ts;
  if (!ev.channel || !ev.user || !threadTs) return false;
  const ts = await startStream(handle.token, ev.channel, threadTs, ev.user, handle.teamId, [firstStep], await slackAgentPersona(handle).catch(() => null));
  if (!ts) return false;
  handle.ts = ts;
  handle.steps = [firstStep];
  // Close the stream the instant it exists → from here it is a plain message we
  // only chat.update, so it can never go stale.
  await stopStream(handle.token, handle.channel, ts, [
    { type: 'task_update', id: firstStep.id, title: firstStep.title, status: firstStep.status },
  ]);
  await repaintLivePlan(handle);
  return true;
}

// Render the current plan state into the (static) plan message via chat.update.
// This is now the ONLY render path — every step and the final close go through
// it; there is no streaming-append path left.
export async function repaintLivePlan(handle: LiveTurn): Promise<void> {
  if (!handle.ts) return;
  const blocks: unknown[] = [{ type: 'plan', title: LIVE_PLAN_TITLE, tasks: buildPlanTasks(handle.steps) }];
  // Stop is only paintable once the turn knows which session it would end;
  // `sessionId` is empty until the session exists, and there is nothing to
  // stop before then. The id travels on the button because the block action
  // that comes back names no turn of its own.
  if (handle.sessionId) {
    blocks.push({
      type: 'actions',
      block_id: 'live_run_controls',
      elements: [
        {
          type: 'button',
          action_id: SLACK_STOP_ACTION,
          text: { type: 'plain_text', text: 'Stop', emoji: true },
          value: handle.sessionId,
        },
      ],
    });
  }
  await updateBlocks(handle.token, handle.channel, handle.ts, LIVE_PLAN_TITLE, blocks);
}

/**
 * Repaint the live message once the turn knows its session, so Stop appears
 * without waiting for the agent's first step — on a slow start that wait is
 * the whole run. Best effort: a message that cannot be updated gains the
 * button on the next step anyway.
 */
export async function showStopOnLivePlan(handle: LiveTurn | null): Promise<void> {
  if (!handle || !handle.ts || !handle.sessionId || handle.finalized) return;
  try {
    await repaintLivePlan(handle);
  } catch (err) {
    console.warn('[slack-webhook] could not repaint the live plan with Stop', {
      sessionId: handle.sessionId,
      err: (err as Error)?.message,
    });
  }
}

export function buildSlackTurnEnv(teamId: string, event: SlackEvent): Record<string, string> {
  const env: Record<string, string> = {};
  if (teamId) env.SLACK_TEAM_ID = teamId;
  if (event.channel) env.SLACK_CHANNEL_ID = event.channel;
  if (event.thread_ts ?? event.ts) env.SLACK_THREAD_TS = (event.thread_ts ?? event.ts)!;
  if (event.ts) env.SLACK_TRIGGER_TS = event.ts;
  if (event.user) env.SLACK_USER_ID = event.user;
  return env;
}

// Close out a turn's live stream. Three shapes of finalization:
//   • answer/error/blocks present → render that as the reply.
//   • nothing present (a "silent" finalize, e.g. the agent ended its turn
//     without `slack send`) → DON'T invent a "_Done._" message. If a plan was
//     streaming, just close it cleanly; if nothing was ever posted, leave the
//     thread untouched. This is what stops an orphaned "On it…" from lingering.
export async function finalizeTurn(
  handle: LiveTurn,
  opts: {
    /** The agent's answer as it wrote it: raw Markdown, rendered here. */
    answer?: string;
    /** Platform failure copy, already mrkdwn: rendered as sections. */
    error?: string;
    /** Block Kit. With `error` (and no `answer`) they are the platform's own
     *  (the agent picker) and pass through, so their action_ids keep their
     *  handlers; otherwise they are the agent's (`slack send --blocks`) and
     *  are sanitized. */
    blocks?: unknown[];
    title?: string;
    /** The step in flight neither finished nor failed — e.g. the turn ended by
     *  ASKING. `complete` would claim work that never happened. */
    unfinished?: boolean;
    /** False: the plan closes without the buttons (the reply below carries them). */
    controls?: boolean;
  },
): Promise<boolean> {
  // True when the reply reached the thread, or there was none to post.
  if (handle.finalized) return false;
  handle.finalized = true;
  const hasContent = Boolean(opts.answer || opts.error || (opts.blocks && opts.blocks.length > 0));
  const content: AnswerContent =
    opts.answer || !opts.error
      ? { markdown: opts.answer ?? '', blocks: opts.blocks }
      : { mrkdwn: opts.error, platformBlocks: opts.blocks };
  const ev = handle.originatingEvent;
  const threadRoot = ev.thread_ts ?? ev.ts ?? handle.triggerTs;
  const hasPlan = Boolean(handle.ts && handle.steps.length > 0);

  // Did the content actually reach the thread? We gate the ✅ on this so we never
  // imply a reply that was rejected, and we fall back to a plain post when every
  // block render fails, so a rejected answer never silently vanishes.
  let rendered = false;
  // The post that carries the controls once this lands; the older posts lose theirs.
  let controlsTs: string | null = null;
  // The session's agent is the author of anything posted fresh below.
  const persona = await slackAgentPersona(handle).catch(() => null);
  const footer = opts.controls === false ? [] : answerFooter(handle, persona);
  const answer = prepareAnswer(content, (hasPlan ? 1 : 0) + footer.length, handle.sessionId);

  // Render the result — BEST-EFFORT. The row is already claimed-finalized by the
  // time we get here, so a Slack API hiccup while rendering must not throw: that
  // would skip the caller's deleteTurn AND (before this) strand the ⏳ forever,
  // since the GC only sweeps UN-finalized rows. We log and fall through to always
  // clear the ⏳ below.
  try {
    if (hasPlan) {
      // A plan message exists — close out the last in-progress step and render the
      // final plan (+ answer/error) into it via chat.update. chat.update is
      // idempotent, so every rung of the ladder is tried until one lands.
      const last = handle.steps[handle.steps.length - 1];
      if (last && last.status === 'in_progress') last.status = opts.unfinished ? 'pending' : opts.error ? 'error' : 'complete';
      const plan = { type: 'plan', title: planTitleFor(opts), tasks: buildPlanTasks(handle.steps) };
      const rungs = answer.rungs.length > 0 ? answer.rungs : [{ name: 'sections' as const, blocks: [] }];
      // The message's `text` is what notifications and screen readers show:
      // the answer itself, not only the plan's title.
      const text = opts.answer && answer.text ? answer.text : planTitleFor(opts);
      // Only a refusal of the payload makes a simpler body worth trying; a
      // timeout may have landed the richer one, which a lower rung would replace.
      const posted = await postAnswerRungs(handle.sessionId, { ...answer, rungs }, footer, (blocks) =>
        updateBlocksResult(handle.token, handle.channel, handle.ts, text, [plan, ...blocks]),
      );
      rendered = posted.ok;
      if (rendered && footer.length > 0) controlsTs = handle.ts;
    } else if (hasContent && ((opts.blocks && opts.blocks.length > 0) || (handle.projectId && handle.sessionId))) {
      // The agent posted no `slack step` (no plan message) but we have a reply or
      // an error to surface — post it fresh in-thread: the body, then the same
      // footer the plan path ends with (the agent, Switch agent, Open in
      // Kortix), so every reply offers the way to the session.
      const posted = await postAnswerRungs(handle.sessionId, answer, footer, (blocks) =>
        postBlocksResult(handle.token, handle.channel, answer.text, blocks, threadRoot, persona),
      );
      rendered = posted.ok;
      controlsTs = posted.ts;
    } else if (hasContent) {
      // Plain post already — slackApiCall retries transient failures, so there's
      // no block-vs-text fallback to add here.
      const ts = await postMessage(handle.token, handle.channel, answer.plain, threadRoot, persona);
      rendered = ts != null;
    }
    // No block render landed — don't lose real content; post it fresh as plain
    // text. After an ambiguous failure (a timeout) the blocks may have landed,
    // and this can duplicate the answer: a rare duplicate beats a lost reply,
    // which is what this path did before the ladder existed.
    if (!rendered && hasContent && (hasPlan || (opts.blocks && opts.blocks.length > 0) || (handle.projectId && handle.sessionId))) {
      const ts = await postMessage(handle.token, handle.channel, plainFallback(handle, answer.plain), threadRoot, persona);
      rendered = ts != null;
    }
    // A silent finalize with no plan message and no content leaves the thread
    // untouched — we just clear the ⏳ below. The ✅ is reserved for a real answer
    // that ACTUALLY posted (never imply a reply that was rejected).
    if (opts.answer && !opts.error && rendered) {
      await addReaction(handle.token, handle.channel, handle.triggerTs, 'white_check_mark');
    }
    // After the answer, so the read never delays it.
    if (controlsTs) {
      const thread = await readThread(handle.token, handle.channel, threadRoot, handle.sessionId);
      await retireOlderControls(handle.token, handle.channel, thread, controlsTs, handle.sessionId);
    }
  } catch (err) {
    console.warn('[slack-webhook] finalize render failed (turn still closed)', { sessionId: handle.sessionId, err: (err as Error)?.message });
  }
  // ALWAYS clear the ⏳ — even if the render above failed — and the pane's
  // status line, which a turn that posted nothing would otherwise keep.
  await removeReaction(handle.token, handle.channel, handle.triggerTs, WORKING_EMOJI).catch(() => {});
  await showWorkingStatus(handle.token, ev, '');
  return rendered || !hasContent;
}

// ── The answer's fallback ladder ─────────────────────────────────────────────
// One answer, several candidate bodies ("rungs"), best first. Slack rejects a
// whole message for one bad block, so a rejected rung falls to the next:
//   agent               the agent's own blocks, sanitized (`platform`: the
//                       platform's own blocks, as built)
//   rendered            the Markdown answer rendered as Block Kit
//   rendered_no_images  the same with images as links (Slack refuses a
//                       message when it cannot fetch an image)
//   sections            the legacy mrkdwn sections: the safety net
// Platform failure copy is mrkdwn already and has only the `sections` rung.

type AnswerRungName = 'platform' | 'agent' | 'rendered' | 'rendered_no_images' | 'sections';

interface AnswerRung {
  name: AnswerRungName;
  blocks: SlackBlock[];
}

/** What a reply carries: the agent's Markdown or platform mrkdwn, and blocks. */
interface AnswerContent {
  markdown?: string;
  mrkdwn?: string;
  /** The agent's blocks: sanitized, so none can act as a platform control. */
  blocks?: unknown[];
  /** The platform's own blocks: posted as built. */
  platformBlocks?: unknown[];
}

interface PreparedAnswer {
  rungs: AnswerRung[];
  /** Top-level `text` of a posted message: notifications and screen readers read it. */
  text: string;
  /** mrkdwn body for a plain-text post, ≤ MAX_BODY. */
  plain: string;
}

interface AnswerAttempt {
  rung: AnswerRungName;
  error?: string;
}

/** The text `slack send --blocks` sends when the agent gave no `--text`. */
const BLOCKS_ONLY_TEXT = 'Done.';
/** chat.update rejects a top-level `text` over 4,000 characters. */
const MAX_TOP_LEVEL_TEXT = 3900;
const TRUNCATED_ANSWER_NOTE = '_… open the session for the full answer._';

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function renderedRung(markdown: string, maxBlocks: number, images: boolean): SlackBlock[] {
  const { blocks, truncated } = renderAnswerBlocks(markdown, { maxBlocks, images });
  // A table's own "N more rows" note already says what was cut when it ends the answer.
  if (blocks.length > 0 && truncated && blocks[blocks.length - 1]!.type !== 'context') {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: TRUNCATED_ANSWER_NOTE }] });
  }
  return blocks;
}

/**
 * Build the rungs for one reply. `reserved` is the blocks the message adds
 * around the body (the plan, the footer); Slack allows 50 in all.
 */
function prepareAnswer(content: AnswerContent, reserved: number, sessionId: string): PreparedAnswer {
  const room = Math.max(1, SLACK_LIMITS.messageBlocks - reserved);
  const rungs: AnswerRung[] = [];
  if (content.platformBlocks && content.platformBlocks.length > 0) {
    rungs.push({ name: 'platform', blocks: content.platformBlocks as SlackBlock[] });
  }

  let agentBlocks: SlackBlock[] = [];
  if (content.blocks && content.blocks.length > 0) {
    const sanitized = sanitizeAgentBlocks(content.blocks, { maxBlocks: room });
    if (sanitized.warnings.length > 0) {
      logger.warn('[slack-webhook] agent blocks adjusted before posting', { sessionId, warnings: sanitized.warnings });
    }
    agentBlocks = sanitized.blocks;
    if (agentBlocks.length > 0) rungs.push({ name: 'agent', blocks: agentBlocks });
  }

  const markdown = (content.markdown ?? '').trim();
  const hasProse = markdown !== '' && markdown !== BLOCKS_ONLY_TEXT;
  // When the agent's blocks are refused, the lower rungs still carry what the
  // blocks said, under the agent's `--text` line.
  const blocksText = agentBlocks.length > 0 ? plainTextOfBlocks(agentBlocks, MAX_BODY + 1) : '';
  const proseAndBlocks = blocksText ? `${markdown}\n\n${blocksText}` : markdown;
  if (hasProse) {
    // A renderer bug must cost the rich rungs, never the answer.
    const safeRender = (images: boolean) => {
      try {
        return renderedRung(proseAndBlocks, room - 1, images);
      } catch (err) {
        logger.warn('[slack-webhook] answer render failed; posting mrkdwn sections', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    };
    const rendered = safeRender(true);
    if (rendered.length > 0) rungs.push({ name: 'rendered', blocks: rendered });
    if (rendered.some((b) => b.type === 'image')) {
      const noImages = safeRender(false);
      if (noImages.length > 0) rungs.push({ name: 'rendered_no_images', blocks: noImages });
    }
  }

  // A blocks-only answer: its notification line is the first header or
  // section; its fallback body is every block's text, so a rejected card or
  // table still reaches the thread whole.
  const blocksOnly = agentBlocks.length > 0 && !hasProse;
  const headline = blocksOnly ? fallbackTextFromBlocks(agentBlocks) || fallbackTextFromBlocks(content.blocks ?? []) : '';
  const mrkdwn = content.mrkdwn ?? (markdown ? markdownToMrkdwn(markdown) : '');
  const source = blocksOnly ? blocksText || mrkdwn : blocksText && mrkdwn ? `${mrkdwn}\n\n${blocksText}` : mrkdwn;
  const plain = source.slice(0, MAX_BODY);
  const sections = toSectionBlocks(plain, source.length > MAX_BODY);
  if (sections.length > 0) rungs.push({ name: 'sections', blocks: sections });

  return { rungs, text: clipText(headline || source, MAX_TOP_LEVEL_TEXT), plain };
}


/**
 * Post the rungs with chat.postMessage, which is NOT idempotent: the next rung
 * is tried only after a definite Slack rejection. An ambiguous failure stops
 * the ladder (a second blocks post would likely duplicate it); the caller still
 * posts the plain-text fallback, as before the ladder.
 */
async function postAnswerRungs(
  sessionId: string,
  answer: PreparedAnswer,
  footer: SlackBlock[],
  post: (blocks: SlackBlock[]) => Promise<{ ok: boolean; ts?: string | null; error?: string }>,
): Promise<{ ok: boolean; ts: string | null }> {
  const attempts: AnswerAttempt[] = [];
  let ok = false;
  let ts: string | null = null;
  for (const rung of answer.rungs) {
    const r = await post([...rung.blocks, ...footer]);
    attempts.push({ rung: rung.name, error: r.error });
    if (r.ok) {
      ok = true;
      ts = r.ts ?? null;
      break;
    }
    // Only a refusal of the payload itself proves nothing landed. Anything
    // else (a timeout, `internal_error`, `fatal_error`) may have posted.
    if (!isSlackBlockRejection(r.error, rung.blocks)) break;
  }
  logAnswerFallback(sessionId, attempts, ok);
  return { ok, ts };
}

/** Say which rung finally rendered, and why the better ones did not. Silent when the first one did. */
function logAnswerFallback(sessionId: string, attempts: AnswerAttempt[], ok: boolean): void {
  if (attempts.length === 0 || (ok && attempts.length === 1)) return;
  const rejected = ok ? attempts.slice(0, -1) : attempts;
  logger.warn('[slack-webhook] answer fell back down the render ladder', {
    sessionId,
    rendered: ok ? attempts[attempts.length - 1]!.rung : null,
    rejected: rejected.map((a) => `${a.rung}: ${a.error ?? 'unknown'}`),
  });
}

// Slack Block Kit caps a section's text at 3000 chars and the outer message has
// its own limits, so we never drop the whole answer into one section. Cap the
// body, split it across a few sections on newline boundaries, and flag overflow.
const MAX_BODY = 11000;
const SECTION_LIMIT = 2900;
const MAX_SECTIONS = 5;

function toSectionBlocks(body: string, truncated = false): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  let rest = body;
  while (rest.length > 0 && blocks.length < MAX_SECTIONS) {
    let take = Math.min(rest.length, SECTION_LIMIT);
    if (rest.length > SECTION_LIMIT) {
      const nl = rest.lastIndexOf('\n', SECTION_LIMIT);
      if (nl > SECTION_LIMIT * 0.6) take = nl;
    }
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: rest.slice(0, take) } });
    rest = rest.slice(take);
  }
  if (truncated || rest.length > 0) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_… truncated — open the session for the full output._' }],
    });
  }
  return blocks;
}

// Plain-text rendering of the body for the chat.postMessage fallback when a block
// render is rejected. postMessage's text field allows far more than a section, so
// the full (already ≤MAX_BODY) body fits; append the session link inline.
function plainFallback(handle: LiveTurn, body: string): string {
  if (handle.projectId && handle.sessionId) {
    const url = sessionWebUrl(config.FRONTEND_URL, handle.projectId, handle.sessionId);
    return `${body}\n\n<${url}|Open session in Kortix ↗>`;
  }
  return body;
}

function planTitleFor(opts: { answer?: string; error?: string; title?: string }): string {
  if (opts.title) return opts.title;
  if (opts.error) return 'Run failed';
  return 'Task complete';
}

// Render stream task chunks as `plan` block tasks for chat.update repaints
// (both the mid-run dead-stream repaint and the final close).
function buildPlanTasks(steps: StreamTaskChunk[]): Array<Record<string, unknown>> {
  return steps.map((s) => {
    const task: Record<string, unknown> = {
      task_id: s.id,
      title: s.title,
      status: s.status,
    };
    // details/output are mrkdwn strings (the skill instructs `<url|label>`), but
    // chat.update rich_text renders plain text elements literally — tokenize
    // into real link/bold/code elements so repaints don't show raw syntax.
    if (s.details) {
      task.details = {
        type: 'rich_text',
        elements: [{ type: 'rich_text_section', elements: mrkdwnToRichTextElements(s.details) }],
      };
    }
    if (s.output) {
      task.output = {
        type: 'rich_text',
        elements: [{ type: 'rich_text_section', elements: mrkdwnToRichTextElements(s.output) }],
      };
    }
    if (s.sources && s.sources.length > 0) task.sources = s.sources;
    return task;
  });
}

/** The footer's block id on an answer. */
const ANSWER_CONTROLS = 'answer_controls';
// Retire the old automatic report footer when an explicit reply replaces it.
const CONTROL_BLOCK_IDS: ReadonlySet<string> = new Set([ANSWER_CONTROLS, 'follow_up_controls']);
/** At most this many older posts lose their controls per answer: a thread from before the rule has one per post. */
const MAX_CONTROLS_RETIRED = 20;

/**
 * What the newest agent post in a thread ends with: Switch agent (the
 * thread's agent picker, in a modal for the clicker) and Open in Kortix (the
 * whole session: logs, files, diff). The agent is already named by the post's
 * author and face. A button, not a slash command: it works in every app's
 * command name and in the DM assistant pane, which runs no slash command.
 * Only the newest post carries it: `retireOlderControls` removes it from the
 * posts before.
 */
export function answerFooter(
  handle: Pick<LiveTurn, 'channel' | 'projectId' | 'sessionId'>,
  persona: SlackPersona | null,
): Array<Record<string, unknown>> {
  const controls: Array<Record<string, unknown>> = [];
  if (persona) {
    controls.push({
      type: 'button',
      action_id: SLACK_SWITCH_AGENT_ACTION,
      text: { type: 'plain_text', text: 'Switch agent', emoji: true },
      value: handle.channel,
    });
  }
  if (handle.projectId && handle.sessionId) {
    controls.push({
      type: 'button',
      action_id: 'session_open',
      text: { type: 'plain_text', text: 'Open in Kortix ↗', emoji: true },
      url: sessionWebUrl(config.FRONTEND_URL, handle.projectId, handle.sessionId),
    });
  }
  return controls.length
    ? [{ type: 'actions', block_id: ANSWER_CONTROLS, elements: controls }]
    : [];
}

function hasControls(message: SlackThreadMessage): boolean {
  return message.blocks.some((block) => typeof block.block_id === 'string' && CONTROL_BLOCK_IDS.has(block.block_id));
}

/** The thread's messages, or null when Slack does not answer: the controls then stay where they are. */
async function readThread(token: string, channel: string, threadTs: string, sessionId: string): Promise<SlackThreadMessage[] | null> {
  const read = await threadMessages(token, channel, threadTs);
  if (Array.isArray(read)) return read;
  logger.warn('[slack-webhook] thread not read; older posts keep their controls', { sessionId, error: read.error });
  return null;
}

/**
 * Remove the controls from every post in `thread` except `keepTs`, the post
 * that carries them now. One set of buttons per thread, under the newest post.
 * Best-effort: a post Slack refuses to edit keeps its buttons.
 */
async function retireOlderControls(
  token: string,
  channel: string,
  thread: SlackThreadMessage[] | null,
  keepTs: string | null,
  sessionId: string,
): Promise<void> {
  if (!thread || !keepTs) return;
  const older = thread.filter((message) => message.ts !== keepTs && hasControls(message)).slice(-MAX_CONTROLS_RETIRED);
  for (const message of older) {
    const blocks = message.blocks.filter((block) => !(typeof block.block_id === 'string' && CONTROL_BLOCK_IDS.has(block.block_id)));
    if (blocks.length === 0) continue;
    const r = await updateBlocksResult(token, channel, message.ts, message.text, blocks);
    if (!r.ok) logger.warn('[slack-webhook] older post keeps its controls', { sessionId, ts: message.ts, error: r.error });
  }
}

// ── Turn-stream relays ──────────────────────────────────────────────────────
// Driven by the in-sandbox agent CLI (POST /turn-stream: `step`/`answer`) and by
// kortixd's turn-end relay (`end`, harness/shared/turn-relay.ts). They own the live
// in-thread message lifecycle, so they live with the rest of it here in turn.ts.

/**
 * Why a relay did NOT reach the thread. Returned to the sandbox verbatim so
 * `slack step` / `slack send` can say what happened instead of `ok: true,
 * relayed: false` (INC-2026-09-08-CONNECTOR-GATEWAY, S3): an agent that cannot
 * tell "no Slack turn is open" from "Slack is down" cannot escalate either.
 */
export type TurnRelayReason =
  /** No live turn row: this turn was not started from Slack (a web prompt on a
   *  Slack-born session), or the row was already closed and deleted. */
  | 'no_open_turn'
  /** The turn was closed with its answer already; a duplicate `slack send`,
   *  or a step after the answer. */
  | 'turn_finalized'
  /** Slack refused the message that opens the live plan block. */
  | 'stream_open_failed'
  /** A late `session.idle` closed the turn first; nothing more can be posted
   *  into it. */
  | 'finalize_lost_race'
  /** The session has no Slack thread to fall back to. */
  | 'no_slack_thread'
  /** The same answer was already rescued into the thread. */
  | 'answer_already_posted'
  /** Slack rejected the post itself. */
  | 'post_failed'
  /** A platform relay (Teams) that reports no finer reason. */
  | 'not_relayed';

export type TurnRelayResult = { ok: true } | { ok: false; reason: TurnRelayReason };

/** "Reading the logs" → "reading the logs", for "My Kortix is reading the logs". */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

export async function relayTurnStepDetailed(
  sessionId: string,
  title: string,
  opts: {
    detail?: string;
    outputForPrev?: string;
    sourcesForPrev?: Array<{ url: string; text: string }>;
  } = {},
): Promise<TurnRelayResult> {
  const handle = await loadTurn(sessionId);
  if (!handle) {
    // A MISSING row is the genuinely interesting case (a step arrived with no
    // turn ever opened, or the turn was closed and deleted under the run);
    // keep a quiet signal for it. A FINALIZED turn is the expected, benign
    // tail — a `slack step` after `slack send` — and stays silent.
    console.warn('[slack-webhook] turn-stream step dropped — no open turn for session', {
      sessionId,
      title: title.slice(0, 80),
    });
    return { ok: false, reason: 'no_open_turn' };
  }
  if (handle.finalized) return { ok: false, reason: 'turn_finalized' };

  // A step names people as text. A mention in a step would notify that person
  // on every repaint of the plan, and the rich_text repaint printed it raw.
  const ids = unlabelledMentionIds(title, opts.detail, opts.outputForPrev);
  const names = ids.length > 0 ? await slackUserNames(handle.token, handle.teamId, ids) : new Map<string, string>();
  const asText = (text: string) => slackMentionsAsText(text, names);

  // First `slack step` → create the plan-checklist message.
  if (!handle.ts) {
    const firstStep: StreamTaskChunk = {
      type: 'task_update',
      id: 'step-0',
      title: asText(title).slice(0, 200),
      status: 'in_progress',
    };
    if (opts.detail) firstStep.details = asText(markdownToMrkdwn(opts.detail)).slice(0, 500);
    const opened = await openPlanMessage(handle, firstStep);
    if (!opened) return { ok: false, reason: 'stream_open_failed' };
    await showWorkingStatus(handle.token, handle.originatingEvent, `is ${lowerFirst(firstStep.title)}`);
    handle.expiry = Date.now() + STREAM_TTL_MS;
    await saveTurn(handle);
    return { ok: true };
  }

  await showWorkingStatus(handle.token, handle.originatingEvent, `is ${lowerFirst(asText(title))}`.slice(0, 120));

  // Subsequent step → mark the previous one complete (with its output/sources),
  // append the new one, and repaint the whole plan via chat.update.
  const last = handle.steps[handle.steps.length - 1];
  if (last && last.status === 'in_progress') {
    last.status = 'complete';
    if (opts.outputForPrev) last.output = asText(markdownToMrkdwn(opts.outputForPrev)).slice(0, 500);
    if (opts.sourcesForPrev && opts.sourcesForPrev.length > 0) {
      last.sources = opts.sourcesForPrev.slice(0, 8).map((s) => ({
        type: 'url',
        url: s.url,
        text: s.text.slice(0, 80),
      }));
    }
  }
  const next: StreamTaskChunk = {
    type: 'task_update',
    id: `step-${handle.steps.length}`,
    title: asText(title).slice(0, 200),
    status: 'in_progress',
  };
  if (opts.detail) next.details = asText(markdownToMrkdwn(opts.detail)).slice(0, 500);
  handle.steps.push(next);
  handle.expiry = Date.now() + STREAM_TTL_MS;
  await repaintLivePlan(handle);
  await saveTurn(handle);
  return { ok: true };
}

export async function relayTurnAnswerDetailed(
  sessionId: string,
  text: string,
  blocks?: unknown[],
): Promise<TurnRelayResult> {
  const handle = await loadTurn(sessionId);
  // NO ROW AT ALL → the turn was closed and deleted (the 30-minute GC sweep)
  // while the run was still going. The answer is real and the thread is still
  // waiting for it, so deliver it anyway instead of returning false into an HTTP
  // 200 the agent reads as "sent". See postAnswerWithoutTurnDetailed.
  if (!handle) return postAnswerWithoutTurnDetailed(sessionId, text, blocks);
  // A FINALIZED row is a turn already closed WITH its reply — a duplicate
  // `slack send`, or a `session.idle` that won the race. Stay quiet.
  if (handle.finalized) return { ok: false, reason: 'turn_finalized' };
  // Win the finalize race against a late session.idle/error relay (or a duplicate
  // send) so the turn is closed exactly once.
  if (!(await claimFinalize(sessionId, handle))) return { ok: false, reason: 'finalize_lost_race' };
  const delivered = await finalizeTurn(handle, { answer: text, blocks });
  await deleteTurn(sessionId, handle);
  // Every write failed: say so, so `slack send` exits non-zero instead of
  // claiming a reply the thread never got.
  if (!delivered) return { ok: false, reason: 'post_failed' };
  // A repeat of this `slack send` (an agent retrying a slow call) finds no row
  // and would post the same answer again through the rescue path below: two
  // identical answers 3 s apart (dev, 2026-12-04). Take the rescue's claim now.
  await claimAnswerRescue(sessionId, text, blocks);
  return { ok: true };
}

function inTurnThread(handle: LiveTurn, channel: string, threadTs: string): boolean {
  const ev = handle.originatingEvent;
  return handle.channel === channel && (ev.thread_ts ?? ev.ts ?? handle.triggerTs) === threadTs;
}

/**
 * The buttons for a reply the session is about to post into the thread of
 * its open Slack turn, or null when the reply goes anywhere else. The gateway
 * appends them to the post, so the reply is the newest post with buttons.
 */
export async function openTurnFooter(input: { sessionId: string; channel: string; threadTs: string }): Promise<SlackBlock[] | null> {
  const handle = await loadTurn(input.sessionId);
  if (!handle || handle.finalized || !inTurnThread(handle, input.channel, input.threadTs)) return null;
  const persona = await slackAgentPersona(handle).catch(() => null);
  return answerFooter(handle, persona) as SlackBlock[];
}

/**
 * The agent answered its Slack turn with `slack send --channel C --thread T`
 * (the follow-up prompt names that exact command) instead of a plain
 * `slack send`. The reply is a connector post, not a turn relay, so the turn
 * stayed open instead of settling on delivery. A reply into the open turn's own thread
 * closes the turn quietly: the plan closes without buttons, the ⏳ clears, the
 * end posts nothing, and `postedTs` (the reply, which carries the buttons from
 * `openTurnFooter`) is the only post in the thread with buttons.
 * True when it closed the turn.
 */
export async function closeTurnAnsweredInThread(input: {
  sessionId: string;
  channel: string;
  threadTs: string;
  postedTs?: string | null;
}): Promise<boolean> {
  const handle = await loadTurn(input.sessionId);
  if (!handle || handle.finalized || !inTurnThread(handle, input.channel, input.threadTs)) return false;
  if (!(await claimFinalize(input.sessionId, handle))) return false;
  await finalizeTurn(handle, { controls: false });
  await addReaction(handle.token, handle.channel, handle.triggerTs, 'white_check_mark').catch(() => {});
  await deleteTurn(input.sessionId, handle);
  if (input.postedTs) {
    const thread = await readThread(handle.token, handle.channel, input.threadTs, input.sessionId);
    await retireOlderControls(handle.token, handle.channel, thread, input.postedTs, input.sessionId);
  }
  return true;
}

// ── Last-resort answer delivery, with no turn row left ────────────────────────
// The row can legitimately be gone by the time the agent answers: the GC closes
// a turn after 30 minutes with no relay, posts "Run timed out", and deletes it.
// The RUN does not stop — a prod session on 2026-09-04 posted three steps,
// went quiet, was closed at 30 minutes, and only finished at 09:06:28, 2h58m
// after it started. `relayTurnAnswer` found no handle, returned false, and the
// route answered the sandbox HTTP 200 `{ok:false}` (projects/routes/turn-stream.ts), so
// the agent believed it had replied and the thread never saw a word of it.
//
// A Slack-started session carries everything needed to reach its own thread in
// `project_sessions.metadata.slack` (channel + thread_ts, written at create time
// in channels/slack/session.ts), so the answer can always be posted. A session
// from any other source has no `metadata.slack` and is left alone.
const ANSWER_RESCUE_TTL_MS = STREAM_TTL_MS;

// One rescue per session per TTL, so a duplicate `slack send` cannot post the
// answer twice. The window is safe: a row must live at least STREAM_TTL_MS
// before anything can reap it, so two genuine rescues are always further apart
// than this claim.
// One rescue per DISTINCT answer per session per TTL: a duplicate `slack send`
// of the same text cannot post twice, while a genuinely new answer — the next
// turn's, in a persistent Slack session whose turn row is gone again — still
// reaches the thread. It was one rescue per session per TTL, which silenced
// every answer after the first within 15 minutes: the "No active Slack turn
// to answer" an agent saw on its second turn (INC-2026-09-08-CONNECTOR-GATEWAY).
// The blocks are part of the answer: two blocks-only sends share the text "Done.".
export async function claimAnswerRescue(sessionId: string, text: string, blocks?: unknown[]): Promise<boolean> {
  const hash = createHash('sha256').update(text);
  if (blocks && blocks.length > 0) hash.update(`\u0000${JSON.stringify(blocks)}`);
  const digest = hash.digest('hex').slice(0, 16);
  // Fail CLOSED. The whole point is to not post twice into a thread someone is
  // reading; a dropped rescue is still recoverable from the session link.
  return claimExpiringKey(`slack:answerrescue:${sessionId}:${digest}`, ANSWER_RESCUE_TTL_MS, {
    onDbError: false,
    log: 'answer-rescue claim failed (suppressing)',
  });
}

export async function postAnswerWithoutTurnDetailed(
  sessionId: string,
  text: string,
  blocks?: unknown[],
): Promise<TurnRelayResult> {
  const thread = await sessionSlackThread(sessionId);
  if (!thread) return { ok: false, reason: 'no_slack_thread' };
  if (!(await claimAnswerRescue(sessionId, text, blocks))) return { ok: false, reason: 'answer_already_posted' };
  if (!(await postInSessionThread(sessionId, thread, { markdown: text, blocks }))) {
    return { ok: false, reason: 'post_failed' };
  }
  return { ok: true };
}

/** The Slack thread a Slack-started session lives in. */
interface SessionSlackThread {
  projectId: string;
  channel: string;
  threadTs: string;
  token: string;
}

/**
 * `project_sessions.metadata.slack`, written once at create
 * (channels/slack/session.ts), and the project's bot token. Null for a session
 * no Slack message started, or a project whose Slack install is gone.
 */
async function sessionSlackThread(sessionId: string): Promise<SessionSlackThread | null> {
  const [row] = await db
    .select({ projectId: projectSessions.projectId, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!row) return null;
  const slack = (row.metadata as { slack?: { channel?: string; thread_ts?: string } } | null)?.slack;
  if (!slack?.channel || !slack.thread_ts) return null;
  const token = await loadSlackTokenForProject(row.projectId);
  if (!token) return null;
  return { projectId: row.projectId, channel: slack.channel, threadTs: slack.thread_ts, token };
}

/** Deliver an explicit `slack send` when there is no live plan to finish. */
async function postInSessionThread(
  sessionId: string,
  thread: SessionSlackThread,
  content: AnswerContent,
): Promise<boolean> {
  const { projectId, channel, threadTs, token } = thread;
  const url = sessionWebUrl(config.FRONTEND_URL, projectId, sessionId);
  const persona = await slackAgentPersona({ sessionId, projectId, token }).catch(() => null);
  const footer = answerFooter({ channel, projectId, sessionId }, persona);
  const answer = prepareAnswer(content, footer.length, sessionId);
  const posted = await postAnswerRungs(sessionId, answer, footer, (blocks) =>
    postBlocksResult(token, channel, answer.text, blocks, threadTs, persona),
  );
  if (posted.ok) {
    const replies = posted.ts ? await readThread(token, channel, threadTs, sessionId) : null;
    await retireOlderControls(token, channel, replies, posted.ts, sessionId);
    return true;
  }
  // No block rung landed. After an ambiguous failure the post may have landed
  // anyway; a rare duplicate beats a lost reply, as before the ladder.
  const fallback = await postMessage(token, channel, `${answer.plain}\n\n<${url}|Open session in Kortix ↗>`, threadTs, persona);
  return fallback != null;
}

// Called when the agent's turn ends — `session.idle` (finished) or
// `session.error` (died) on the ROOT runtime session, relayed by kortixd. The
// daemon relays only the root session's turn end, so
// we finalize unconditionally: there is NO server-side pin re-check. Comparing
// the relayed id against a possibly-stale DB pin is exactly what used to drop a
// real turn's idle and leave the ⏳ spinning forever. If the agent already
// replied via `slack send`, claimFinalize makes this a no-op. Idle closes
// silently (finalizeTurn's silent path); error surfaces an honest failure line.
/**
 * A `session.idle` that arrives within this window of the turn's last
 * activity is DEFERRED, not applied. A runtime that wakes for a follow-up can
 * replay the previous turn's idle within seconds of the new turn's row being
 * written; applying it closed and deleted the fresh row, and every `slack
 * step` and the final `slack send` of the run that then started found "no
 * open turn" (INC-2026-09-08-CONNECTOR-GATEWAY, S2/S3). A real end that lands
 * this early is re-checked after the window and applied then, if the turn is
 * still open and nothing moved.
 */
const IDLE_END_GRACE_MS = Number(process.env.KORTIX_SLACK_IDLE_END_GRACE_MS || 20_000);

function turnLastActivityAt(handle: LiveTurn): number {
  // `expiry` is written as now + STREAM_TTL_MS at creation and on every step,
  // so it is the only clock the row keeps of its own activity.
  return handle.expiry - STREAM_TTL_MS;
}

export async function relayTurnEnd(
  sessionId: string,
  status: 'idle' | 'error' = 'idle',
  errorInfo?: TurnErrorInfo,
  opts: { messageId?: string; deferred?: LiveTurn } = {},
): Promise<boolean> {
  const handle = await loadTurn(sessionId);
  if (!handle) {
    // No live plan to settle. Report and other background turns must send explicitly.
    if (status === 'error') {
      console.warn('[slack-webhook] turn-end ERROR relay dropped — no open turn for session', { sessionId });
    }
    return false;
  }
  if (handle.finalized) return false;
  const deferred = opts.deferred;
  if (deferred && (handle.channel !== deferred.channel || handle.triggerTs !== deferred.triggerTs || handle.promptKey !== deferred.promptKey)) return false;
  if (handle.promptKey) {
    // The webhook opens a plan before delivering the prompt. An older turn's
    // end is valid for the session, but not for the Slack prompt waiting to run.
    if (!opts.messageId) return false;
    const { turnMatchesFollowUp } = await import('../../projects/surface');
    if (!(await turnMatchesFollowUp(sessionId, opts.messageId, handle.promptKey))) return false;
  }
  const sinceActivity = Date.now() - turnLastActivityAt(handle);
  // Initial turns and plans written by older replicas have no queue key.
  if (status === 'idle' && !handle.promptKey && sinceActivity < IDLE_END_GRACE_MS) {
    console.info('[slack-webhook] turn-end deferred — turn is younger than the idle grace window', {
      sessionId,
      sinceActivityMs: sinceActivity,
      deferred: Boolean(deferred),
    });
    setTimeout(() => {
      void relayTurnEnd(sessionId, status, errorInfo, { ...opts, deferred: handle }).catch((err) =>
        console.warn('[slack-webhook] deferred turn-end failed', { sessionId, err }),
      );
    }, IDLE_END_GRACE_MS - sinceActivity + 250).unref();
    return true;
  }
  if (!(await claimFinalize(sessionId, handle))) return false;
  if (status === 'error') {
    // Turn the runtime error into honest, specific copy (out of credits /
    // usage limit / provider auth / the real error), not a blank failure line.
    const classified = classifyTurnError(errorInfo);
    await finalizeTurn(
      handle,
      // A user-initiated stop is not a failure — close quietly (retitle the plan,
      // no alarming body) instead of posting red failure copy.
      classified.aborted
        ? { title: classified.title }
        : { error: classified.text, title: classified.title },
    );
  } else {
    await finalizeTurn(handle, {});
  }
  await deleteTurn(sessionId, handle);
  return true;
}

// A session this thread was waiting on died during async provisioning (provider
// capacity, git-auth, generic). The agent never ran, so no step/answer/`end`
// ever arrives — without this the ⏳ sits until the 30-min GC closes it with the
// wrong reason. The platform already classified a friendly message, so post it
// AS-IS (don't re-run classifyTurnError on it). One of the session-failure
// notifiers; a no-op for a non-Slack session, because loadTurn never returns
// another platform's row (Teams has its own relay, teams/turn.ts).
export async function relayProvisioningFailure(sessionId: string, message: string): Promise<boolean> {
  const handle = await loadTurn(sessionId);
  if (!handle || handle.finalized) return false;
  if (!(await claimFinalize(sessionId, handle))) return false;
  const detail = (message ?? '').trim().slice(0, 400) || 'Provisioning failed before the run could start.';
  await finalizeTurn(handle, { error: `:warning: *I couldn't start this run.* ${detail}`, title: "Couldn't start" });
  await deleteTurn(sessionId, handle);
  return true;
}

// Wire the relay into the platform's provisioning-failure hook (dependency-
// inverted so platform/ never imports channels/). Runs once when this module is
// first imported — which is at server boot, since the Slack app mounts it.
registerSessionFailureNotifier(relayProvisioningFailure);

/**
 * Closing the card is not ending the run. A turn this sweep reaps has been
 * silent for 30 minutes, but the runtime can still hold its assistant message
 * OPEN — and while it does, every later prompt in that conversation is
 * accepted and never runs. Seen on dev 2026-09-19: two messages vanished that
 * way over two days. Imported lazily so the channel modules keep no static
 * edge into the session-lifecycle engine.
 */
async function abortDeadRuntimeTurn(sessionId: string): Promise<void> {
  try {
    const { abortRuntimeTurn } = await import('../../projects/session-lifecycle/abort-runtime-turn');
    await abortRuntimeTurn(sessionId);
  } catch {
    /* housekeeping: a runtime that cannot be reached needs no abort */
  }
}
