/**
 * Which threads of a chat wait for a worker, and whose turn it is.
 *
 * At most {@link AGENT_CHAT_RUNNING_THREADS_MAX} workers of a chat run at once.
 * A new thread past that is stored and waits: its routing job runs, finds no
 * place, and is put back (`JobDeferred`), until the threads before it started
 * and a worker finished. A thread waits while its routing job is queued and no
 * `thread` run names it.
 */
import { jobQueue } from '@kortix/db';
import { agentChatRuns } from '@kortix/db/schema';
import { and, eq, gt, like, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { runQueueNow } from '../../../shared/job-queue';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export const AGENT_CHAT_QUEUE = 'agent-chat.messages';
/** Workers of one chat that may run at once; a new thread past it waits for a place. */
export const AGENT_CHAT_RUNNING_THREADS_MAX = 5;
/** Threads of one chat that work or wait; a new thread past it answers `429 bot_thread_limit`. */
export const AGENT_CHAT_BUSY_THREADS_MAX = 25;
/** A thread with no place looks again after this long; a worker that finishes wakes it sooner. */
export const THREAD_PLACE_RETRY_MS = 15_000;

/** The job order of one thread: its jobs run one at a time, in send order. Pure. */
export function threadOrderKey(chatId: string, root: string): string {
  return `agent-chat:${chatId}:${root}`;
}

/** The threads of `chatId` that wait for a worker, the first in line first. */
async function waitingThreads(tx: Executor, chatId: string): Promise<{ root: string; seq: number }[]> {
  const rows = await tx.execute<{ root: string; seq: string | number }>(sql`
    select split_part(j.order_key, ':', 3) as root, min(j.order_seq) as seq
      from ${jobQueue} j
     where j.queue = ${AGENT_CHAT_QUEUE} and j.status = 'queued' and j.order_key like ${`agent-chat:${chatId}:%`}
       and not exists (select 1 from ${agentChatRuns} r
         where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id::text = split_part(j.order_key, ':', 3))
     group by 1 order by 2`);
  return [...rows].map((row) => ({ root: row.root, seq: Number(row.seq) }));
}

async function runningThreads(tx: Executor, chatId: string): Promise<number> {
  return tx.$count(agentChatRuns, and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')));
}

/** The root messages of the threads that wait for a worker, the first in line first. */
export async function waitingThreadRoots(chatId: string): Promise<string[]> {
  return (await waitingThreads(db, chatId)).map((thread) => thread.root);
}

/** Threads of a chat that hold a worker or wait for one. Read in the caller's transaction. */
export async function busyThreadCount(tx: Tx, chatId: string): Promise<number> {
  // The line first, and each thread once: one that starts between the two reads is in both.
  const busy = new Set((await waitingThreads(tx, chatId)).map((thread) => thread.root));
  const running = await tx
    .select({ root: agentChatRuns.threadRootId, run: agentChatRuns.runId })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')));
  for (const { root, run } of running) busy.add(root ?? run);
  return busy.size;
}

/**
 * Whether a thread with no worker may start one now: the running workers and
 * the threads ahead of it leave a place. Jobs that run side by side each read
 * the same line, so no two take one place.
 */
export async function threadHasPlace(chatId: string, root: string, seq: number): Promise<boolean> {
  // The line first: a thread that starts between the two reads counts twice, never not at all.
  const line = await waitingThreads(db, chatId);
  const own = line.find((thread) => thread.root === root)?.seq ?? seq;
  const ahead = line.filter((thread) => thread.root !== root && thread.seq < own).length;
  return ahead + (await runningThreads(db, chatId)) < AGENT_CHAT_RUNNING_THREADS_MAX;
}

/** A worker of `chatId` finished: the threads that were put back (no attempt counted) look for a place now. */
export async function wakeWaitingThreads(chatId: string): Promise<void> {
  const woken = await db
    .update(jobQueue)
    .set({ runAt: sql`now()` })
    .where(
      and(
        eq(jobQueue.queue, AGENT_CHAT_QUEUE),
        eq(jobQueue.status, 'queued'),
        eq(jobQueue.attempts, 0),
        like(jobQueue.orderKey, `agent-chat:${chatId}:%`),
        gt(jobQueue.runAt, sql`now()`),
      ),
    )
    .returning({ queue: jobQueue.queue });
  if (woken.length > 0) await runQueueNow(AGENT_CHAT_QUEUE);
}
