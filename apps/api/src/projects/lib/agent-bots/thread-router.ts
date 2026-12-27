/**
 * The thread router of the decoupled agent chat (flag `kortix_v2_ux`): which
 * thread a plain message (`continue_thread`, no `thread_root_id`) joins once
 * the Agent has answered the chat's last thread. The spec is
 * `.agents/skills/kortix-bot/references/decoupled-chat.md`.
 *
 *   the last thread is unanswered  → the message joins it, no call (threads.ts, the burst rule)
 *   else, the router is on         → a judgment model reads the chat's threads
 *     the judge                    → the newest threads: does the message follow up on one, which
 *                                    one, and is it small talk
 *     the subject call             → every thread of the chat with its latest messages, one question
 *                                    a thread: is the message about this thread's subject
 *     it follows up on one, clearly → that thread, also while its worker is at work
 *     a thread is about its subject → that thread, however old: the session that has the context
 *                                    takes the message, also when the message stands by itself
 *     small talk                    → the thread the time rules give, else the newest thread
 *     no thread is about it         → a new thread
 *     no clear call                 → the time rules of threads.ts decide
 *   the router is off, slow, wrong → the time rules of threads.ts decide
 *
 * The model is TypeSafe's Jev: it returns probabilities for questions the code
 * asks, never text. The code owns the candidates, the thresholds and the pick,
 * and a pick is only ever one of the threads it sent. The judge and the subject
 * call run side by side and share one deadline; a subject call that fails
 * leaves the judge of the newest threads to decide. The router is off
 * without `TYPESAFE_API_KEY`, and for an account inside the EU data boundary:
 * the service runs in the US only.
 *
 * In prod it also waits for the vendor's subprocessor row to take effect.
 *
 * Nothing here throws into a post, and nothing here logs a message, a topic
 * or the model's answer: ids, numbers and the vendor's status only.
 */
import { SUBPROCESSORS_CORE, SUBPROCESSORS_OPTIONAL, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import { agentChatMessages, agentChatRuns } from '@kortix/db/schema';
import { genuiToMarkdown } from '@kortix/sdk/genui';
import { sql } from 'drizzle-orm';
import { accountDataBoundary } from '../../../accounts/data-boundary-core';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { loggedError } from './types';

/** The pinned model: an alias such as `jev-latest` can change its answers under a threshold. */
export const THREAD_ROUTER_MODEL = 'jev-1.16.0';
/** Every call of one decision, connect to last byte. A post never waits longer for its thread. */
export const THREAD_ROUTER_TIMEOUT_MS = 1_500;
/** The vendor's row in the subprocessor list starts with this name. */
export const THREAD_ROUTER_SUBPROCESSOR = 'TypeSafe';
/** Messages scanned, newest first, to find the chat's threads. */
const ROUTER_SCAN = 1_000;

/** Threads the judge reads: the chat's newest, with their latest messages. */
export const ROUTER_THREADS_MAX = 5;
/** Threads of one chat the router reads in all, newest first: the subject call asks about each of them. */
export const ROUTER_POOL_MAX = 100;
/** A thread older than this is no candidate. */
export const ROUTER_THREAD_AGE_MAX_MS = 14 * 24 * 60 * 60_000;
/** Newest messages of one thread the model sees. */
export const ROUTER_THREAD_MESSAGES = 3;
/** The longest quoted message, topic and new message. */
export const ROUTER_QUOTE_CHARS = 280;
export const ROUTER_TOPIC_CHARS = 120;
export const ROUTER_TEXT_CHARS = 2_000;
/** File names of the new message the model sees. */
const ROUTER_FILES_MAX = 5;

/** The message continues a thread at or above this probability, and is new work at or below {@link ROUTER_NEW_MAX}. */
export const ROUTER_JOIN_MIN = 0.5;
export const ROUTER_NEW_MAX = 0.3;
/** With several candidates, the picked thread's share of the probability. */
export const ROUTER_PICK_MIN = 0.6;
/** A thread is about the message's own subject at or above this probability. */
export const ROUTER_FITS_MIN = 0.5;
/** Threads this close to the likeliest one are about the subject as much as it is: the newest of them takes the message. */
export const ROUTER_FITS_MARGIN = 0.15;
/** A message this likely to need no work of its own is small talk: it starts no thread while the chat has one to reuse. */
export const ROUTER_LIGHT_MIN = 0.7;

export type RouterThreadStatus = 'waiting' | 'working' | 'done' | 'stopped';

/** One thread the router may pick. */
export interface RouterThread {
  /** The thread's root message id. Never sent to the model. */
  root: string;
  /** What the thread is about: its first message, else its worker's title. */
  topic: string;
  status: RouterThreadStatus;
  /** Since the thread's newest message. */
  idleMs: number;
  /** The thread's newest messages as quoted lines, oldest first. */
  latest: string[];
}

export interface RouterInput {
  text: string;
  fileNames: string[];
  /** Newest first. */
  threads: RouterThread[];
}

/** What the model answered, validated. */
export interface RouterJudgment {
  /** Probability that the message continues one of the threads. */
  continues: number;
  /** Probability that the message needs no work of its own. */
  light: number;
  /** The thread it fits best, and that thread's share (1 when one thread was sent). */
  pick: { root: string; p: number };
  /**
   * Every thread the router read, newest first: the probability that the thread is about the message's own
   * subject, asked of it alone.
   */
  about: Array<{ root: string; p: number }>;
}

export type RouterDecision =
  /**
   * Join this thread. `subject`: the thread was chosen for its subject, not as the one the message
   * follows up on. When it cannot take the message, the message is new work, never another thread's.
   */
  | { kind: 'thread'; root: string; subject?: true }
  /** Start a new thread. */
  | { kind: 'new' }
  /** Small talk: the time rules decide, and where they would start a thread it joins the newest one instead. */
  | { kind: 'light'; root: string }
  /** No clear call: the time rules decide. */
  | { kind: 'rules' };

/** The option name of the thread at `index`: `A`, `B`, … The model sees these, never an id. Pure. */
export function routerThreadKey(index: number): string {
  return String.fromCharCode(65 + index);
}

/** The name of the subject call's question about the thread at `index`: `T1`, `T2`, … Pure. */
export function routerSubjectKey(index: number): string {
  return `T${index + 1}`;
}

/**
 * What "the same subject" means to the model. A subject is as wide as a topic:
 * a second question about one game, one language or one product is about the
 * thread's subject, also when it shares no word with the thread but the topic's
 * name. Without the second sentence of `true` the model reads a subject as
 * narrowly as one question, and a person's questions on one topic each start
 * a session.
 */
const SUBJECT_CRITERIA = {
  true: 'It names or clearly means the same project, product, document or subject, or asks to change, continue or ask about that work. Another question on the same topic counts: two questions about one game, one sport, one hobby, one skill, one language, one programming language, one trip, one product, one device, one period of history or one field of study share a subject.',
  false: 'It is about another topic, or it gives no sign of which work it means.',
};

/**
 * Whether the message is about the subject of the thread at `path`. Asked of
 * each thread alone: threads on one subject each get their own probability,
 * where a choice between them would split one.
 */
function subjectQuestion(path: string): Record<string, unknown> {
  return {
    type: 'noul',
    instructions: `Is the new \`message\` about the same subject or the same piece of work as \`${path}\`?`,
    criteria: SUBJECT_CRITERIA,
  };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** "3 minutes ago", for the model. Pure. */
export function routerAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const STATUS_WORDS: Readonly<Record<RouterThreadStatus, string>> = {
  waiting: 'the agent has not started on it yet',
  working: 'the agent is working on it now',
  done: 'the agent answered',
  stopped: 'the agent stopped before it finished',
};

/**
 * The request body of the judge's call (`POST /v1/systemone`): the state the
 * model reads and the questions it answers. Judgments over the same state,
 * asked together: whether the message continues any thread, whether it needs
 * work of its own, (with two threads or more) which thread, and of each
 * thread alone whether the message is about its subject. A yes-or-no question
 * beside the choice, not a "none of these" option: an extra option competes
 * with the real ones for probability. Pure.
 */
export function routerRequest(model: string, input: RouterInput): Record<string, unknown> {
  const threads: Record<string, unknown> = {};
  const options: Record<string, string> = {};
  const fits: Record<string, unknown> = {};
  input.threads.forEach((thread, index) => {
    const key = routerThreadKey(index);
    fits[`fits_${key}`] = subjectQuestion(`threads.${key}`);
    threads[key] = {
      topic: clip(thread.topic, ROUTER_TOPIC_CHARS),
      status: STATUS_WORDS[thread.status],
      last_active: routerAge(thread.idleMs),
      latest_messages: thread.latest.slice(-ROUTER_THREAD_MESSAGES).map((line) => clip(line, ROUTER_QUOTE_CHARS)),
    };
    options[key] = `\`message\` belongs to the work or talk of \`threads.${key}\`.`;
  });
  const files = input.fileNames.slice(0, ROUTER_FILES_MAX).map((name) => clip(name, ROUTER_TOPIC_CHARS));
  return {
    model,
    state: {
      message: clip(input.text, ROUTER_TEXT_CHARS) || '(no text)',
      ...(files.length > 0 ? { attached_files: files } : {}),
      threads,
    },
    questions: {
      continues: {
        type: 'noul',
        instructions:
          'A person chats with an AI agent. `threads` are their earlier threads with it. Does the new `message` continue one of these threads?',
        criteria: {
          true: 'The message follows up on a thread, corrects or changes its result, answers a question the agent asked there, asks about its work, asks for the same work again, or cannot be understood without it.',
          false: 'The message is a new, self-contained request or topic that none of the threads is about.',
        },
      },
      light: {
        type: 'noul',
        instructions:
          'Is the new `message` only social talk, or a question about this chat, the agent or the person, with no subject or task of its own?',
        criteria: {
          true: 'A greeting, thanks, an acknowledgement, small talk, or a question about the chat, the agent or the person themselves (a name, the time, "are you there").',
          false:
            'A request, or a question about a subject of its own, also a short one that general knowledge answers. Anything that needs tools, files, connected accounts, research, writing or building.',
        },
      },
      ...(input.threads.length > 1
        ? {
            thread: {
              type: 'choice',
              instructions: 'Which thread in `threads` is the new `message` most likely a part of?',
              criteria: options,
            },
          }
        : {}),
      ...fits,
    },
  };
}

/**
 * The request body of the subject call: one question a thread, and each
 * question carries its own thread (its topic and its latest messages, the
 * person's and the agent's). The state holds only the new message, so the
 * model judges a thread without reading the others: with every thread in the
 * state its answers fall as the chat grows. Pure.
 */
export function routerSubjectRequest(model: string, input: RouterInput): Record<string, unknown> {
  const questions: Record<string, unknown> = {};
  input.threads.forEach((thread, index) => {
    questions[routerSubjectKey(index)] = {
      type: 'noul',
      instructions: {
        thread: {
          topic: clip(thread.topic, ROUTER_TOPIC_CHARS),
          last_active: routerAge(thread.idleMs),
          latest_messages: thread.latest.slice(-ROUTER_THREAD_MESSAGES).map((line) => clip(line, ROUTER_QUOTE_CHARS)),
        },
        question: 'Is the new `message` about the same subject or the same piece of work as `thread`?',
      },
      criteria: SUBJECT_CRITERIA,
    };
  });
  const files = input.fileNames.slice(0, ROUTER_FILES_MAX).map((name) => clip(name, ROUTER_TOPIC_CHARS));
  return {
    model,
    state: {
      message: clip(input.text, ROUTER_TEXT_CHARS) || '(no text)',
      ...(files.length > 0 ? { attached_files: files } : {}),
    },
    questions,
  };
}

function probability(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * The model's answer to {@link routerRequest} for `threads`, or null when any
 * part of it is missing, out of range, or names a thread that was not sent.
 * Pure.
 */
export function routerJudgment(body: unknown, threads: readonly RouterThread[]): RouterJudgment | null {
  const answers = record(record(body)?.answers);
  if (!answers || threads.length === 0) return null;
  const continues = probability(record(answers.continues)?.noul);
  const light = probability(record(answers.light)?.noul);
  if (continues === null || light === null) return null;
  // A missing answer here is 0: this probability only ever adds a join.
  const about = threads.map((thread, at) => ({
    root: thread.root,
    p: probability(record(answers[`fits_${routerThreadKey(at)}`])?.noul) ?? 0,
  }));
  if (threads.length === 1) return { continues, light, pick: { root: threads[0]!.root, p: 1 }, about };
  const thread = record(answers.thread);
  const choice = typeof thread?.choice === 'string' ? thread.choice : null;
  const index = choice ? threads.findIndex((_, i) => routerThreadKey(i) === choice) : -1;
  const p = choice ? probability(record(thread?.probabilities)?.[choice]) : null;
  if (index < 0 || p === null) return null;
  return { continues, light, pick: { root: threads[index]!.root, p }, about };
}

/**
 * The thread that is about the message's subject, or null: of the threads at
 * or above {@link ROUTER_FITS_MIN}, the newest one within
 * {@link ROUTER_FITS_MARGIN} of the likeliest. Threads on one subject are each
 * a right place, and the newest has the freshest context. The thread's state
 * does not count: one whose agent has not started, is at work or went idle
 * takes the message all the same, so one subject keeps one session. Pure.
 */
export function routerSubjectThread(about: RouterJudgment['about']): string | null {
  const open = about.filter((thread) => thread.p >= ROUTER_FITS_MIN);
  if (open.length === 0) return null;
  const best = Math.max(...open.map((thread) => thread.p));
  return open.find((thread) => thread.p >= best - ROUTER_FITS_MARGIN)?.root ?? null;
}

/**
 * The subject call's answer for `threads`: of each thread, in their order, the
 * probability that the message is about its subject. A thread with no usable
 * answer counts as 0, as in {@link routerJudgment}: this probability only ever
 * adds a join. Null when the body carries no answers. Pure.
 */
export function routerSubjects(body: unknown, threads: readonly RouterThread[]): number[] | null {
  const answers = record(record(body)?.answers);
  if (!answers) return null;
  const found: number[] = [];
  for (let index = 0; index < threads.length; index += 1) {
    found.push(probability(record(answers[routerSubjectKey(index)])?.noul) ?? 0);
  }
  return found;
}

/**
 * Where a message goes, from the model's judgment.
 *
 * A follow-up with a clear pick joins the pick: the choice weighs the newest
 * threads against each other, and that settles which thread a message with no
 * subject of its own ("yes, do that") means. Then the subject decides: a
 * thread that is about the message's subject takes it
 * ({@link routerSubjectThread}), also when the message stands by itself. The
 * session that already has the context answers, and a person's questions on
 * one subject do not each start a session. Small talk about no thread reuses
 * the newest thread (`newest`) where the time rules would start one. A
 * message no thread is about, that follows up on nothing, starts a new
 * thread. Everything else is left to the time rules: doubt never moves a
 * message. Pure.
 */
export function routerDecision(judgment: RouterJudgment, newest?: string): RouterDecision {
  const { pick } = judgment;
  const follows = judgment.continues >= ROUTER_JOIN_MIN;
  if (follows && pick.p >= ROUTER_PICK_MIN) return { kind: 'thread', root: pick.root };
  const subject = routerSubjectThread(judgment.about);
  if (subject) return { kind: 'thread', root: subject, subject: true };
  if (follows) return { kind: 'rules' };
  // Small talk needs no worker of its own: it reuses the newest thread's.
  if (judgment.light >= ROUTER_LIGHT_MIN) return newest ? { kind: 'light', root: newest } : { kind: 'rules' };
  if (judgment.continues <= ROUTER_NEW_MAX) return { kind: 'new' };
  return { kind: 'rules' };
}

/**
 * On prod the vendor may read customer text only from its subprocessor row's
 * effective date (DPA section 7.3: 30 days' notice; the `compliance` skill),
 * so without a row prod never calls it. Other environments hold synthetic
 * data. Pure.
 */
export function threadRouterNoticeServed(env: string, today: string): boolean {
  if (env !== 'prod') return true;
  const row = [...SUBPROCESSORS_CORE, ...SUBPROCESSORS_OPTIONAL].find((r) => r.name.startsWith(THREAD_ROUTER_SUBPROCESSOR));
  const effective = row ? subprocessorEffectiveDate(row) : null;
  return row !== undefined && (effective === null || today >= effective);
}

/** The router has a key it can use. A value dotenvx could not decrypt is no key. */
export function threadRouterConfigured(): boolean {
  const key = config.TYPESAFE_API_KEY;
  if (!key || key.startsWith('encrypted:')) return false;
  return threadRouterNoticeServed(config.INTERNAL_KORTIX_ENV, new Date().toISOString().slice(0, 10));
}

/** One quoted line of a thread, for the model. Pure. */
function routerLine(row: { author: string; source: string; text: string }): string {
  const who = row.source === 'notice' ? 'Notice' : row.author === 'person' ? 'Person' : 'Agent';
  return `${who}: ${row.author === 'person' ? row.text : genuiToMarkdown(row.text)}`;
}

type ThreadRow = {
  root: string;
  idle_ms: string | number;
  /** Null for a thread whose worker has not started. */
  title: string | null;
  status: string | null;
  root_text: string;
};

const topicOf = (row: ThreadRow): string => genuiToMarkdown(row.root_text).trim() || (row.title ?? '').trim() || '(files only)';

/**
 * The threads a plain message may join: the chat's threads up to `seq`,
 * newest first, at most `limit`. Every thread is a candidate, whatever its
 * worker does: not started yet (a thread the person opened that still waits
 * for its worker), starting, at work, or idle with its box stopped (a
 * delivery starts the box again). Only a thread whose worker failed is none.
 * Its root is a top-level message that is no notice and no task's
 * post, and its newest message is younger than {@link ROUTER_THREAD_AGE_MAX_MS}.
 */
async function candidateRows(chatId: string, seq: number, limit: number): Promise<ThreadRow[]> {
  const found = await db.execute<ThreadRow>(sql`
    with recent as (
      select coalesce(m.thread_root_id, m.message_id) as root, m.seq, m.created_at
        from ${agentChatMessages} m
       where m.chat_id = ${chatId}::uuid and m.seq <= ${seq}
       order by m.seq desc limit ${ROUTER_SCAN}
    ), roots as (
      select root, max(seq) as last_seq, max(created_at) as last_at from recent group by root
    )
    select r.root::text as root, extract(epoch from now() - r.last_at) * 1000 as idle_ms,
           w.title, w.status, left(rm.text, ${ROUTER_TEXT_CHARS}) as root_text
      from roots r
      join ${agentChatMessages} rm
        on rm.message_id = r.root and rm.chat_id = ${chatId}::uuid
       and rm.thread_root_id is null and rm.task_id is null and rm.source <> 'notice'
      left join lateral (
        select run.title, run.status from ${agentChatRuns} run
         where run.chat_id = ${chatId}::uuid and run.trigger = 'thread' and run.thread_root_id = r.root
         order by run.created_at desc limit 1
      ) w on true
     where (w.status in ('running', 'done') or (w.status is null and rm.author = 'person')) and r.last_at > now() - make_interval(secs => ${ROUTER_THREAD_AGE_MAX_MS / 1000})
     order by r.last_seq desc
     limit ${limit}`);
  return [...found];
}

/** Each thread as the judge reads it: with its newest messages. */
async function withLatest(chatId: string, seq: number, threads: readonly ThreadRow[]): Promise<RouterThread[]> {
  if (threads.length === 0) return [];
  const roots = sql.join(threads.map((thread) => sql`${thread.root}::uuid`), sql`, `);
  const lines = await db.execute<{ root: string; seq: string | number; author: string; source: string; text: string }>(sql`
    select t.root::text as root, m.seq, m.author, m.source, m.text
      from unnest(array[${roots}]) as t(root)
     cross join lateral (
       -- Two branches, each on its own index: one filter over both walks the chat back to its first message.
       select x.seq, x.author, x.source, left(x.text, ${ROUTER_TEXT_CHARS}) as text
         from (
           select r.seq, r.author, r.source, r.text from ${agentChatMessages} r
            where r.message_id = t.root and r.chat_id = ${chatId}::uuid and r.seq <= ${seq}
           union all
           (select y.seq, y.author, y.source, y.text from ${agentChatMessages} y
             where y.chat_id = ${chatId}::uuid and y.thread_root_id = t.root and y.seq <= ${seq}
             order by y.seq desc limit ${ROUTER_THREAD_MESSAGES})
         ) x
        order by x.seq desc limit ${ROUTER_THREAD_MESSAGES}
     ) m`);
  const byRoot = new Map<string, Array<{ seq: number; author: string; source: string; text: string }>>();
  for (const line of lines) {
    const list = byRoot.get(line.root) ?? [];
    list.push({ ...line, seq: Number(line.seq) });
    byRoot.set(line.root, list);
  }
  return threads.map((thread) => {
    const newest = (byRoot.get(thread.root) ?? []).sort((a, b) => a.seq - b.seq);
    const last = newest[newest.length - 1];
    const status: RouterThreadStatus = last?.source === 'notice' ? 'stopped' : thread.status === null ? 'waiting' : thread.status === 'running' ? 'working' : 'done';
    return { root: thread.root, topic: topicOf(thread), status, idleMs: Number(thread.idle_ms), latest: newest.map(routerLine) };
  });
}

/** The chat's newest threads as the judge reads them, newest first, at most {@link ROUTER_THREADS_MAX}. */
export async function routerThreads(chatId: string, seq: number): Promise<RouterThread[]> {
  return withLatest(chatId, seq, await candidateRows(chatId, seq, ROUTER_THREADS_MAX));
}

/**
 * Every thread of the chat the router reads, up to `seq`, newest first, at
 * most {@link ROUTER_POOL_MAX}, each with its latest messages. The judge
 * reads the first {@link ROUTER_THREADS_MAX}; the subject call reads them all.
 */
export async function routerPool(chatId: string, seq: number): Promise<RouterThread[]> {
  return withLatest(chatId, seq, await candidateRows(chatId, seq, ROUTER_POOL_MAX));
}

/** One call to the model, over by `deadline`. Null on a timeout or a refusal. Never throws. */
async function routerCall(body: Record<string, unknown>, fields: Record<string, unknown>, deadline: number): Promise<unknown | null> {
  try {
    const response = await fetch(`${config.TYPESAFE_API_URL.replace(/\/+$/, '')}/v1/systemone`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.TYPESAFE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    if (!response.ok) {
      // The body can quote the request, which is the person's text: the status only.
      await response.body?.cancel().catch(() => undefined);
      logger.warn('[agent-chat] thread router refused; the time rules decide', { ...fields, upstream_status: response.status });
      return null;
    }
    return await response.json();
  } catch (error) {
    logger.warn('[agent-chat] thread router call failed; the time rules decide', { ...fields, error: error instanceof Error ? error.name : 'error' });
    return null;
  }
}

/** The judge's call. Null on a timeout, a refusal or an answer that does not hold. Never throws. */
async function routerAnswer(input: RouterInput, fields: Record<string, unknown>, deadline: number): Promise<RouterJudgment | null> {
  const body = await routerCall(routerRequest(THREAD_ROUTER_MODEL, input), { ...fields, call: 'judge' }, deadline);
  if (body === null) return null;
  const judgment = routerJudgment(body, input.threads);
  if (!judgment) logger.warn('[agent-chat] thread router answer not usable; the time rules decide', { ...fields, call: 'judge' });
  return judgment;
}

/** The subject call. Null on a timeout, a refusal or an answer that does not hold. Never throws. */
async function routerSubjectAnswer(input: RouterInput, fields: Record<string, unknown>, deadline: number): Promise<number[] | null> {
  const body = await routerCall(routerSubjectRequest(THREAD_ROUTER_MODEL, input), { ...fields, call: 'subject' }, deadline);
  if (body === null) return null;
  const subjects = routerSubjects(body, input.threads);
  if (!subjects) logger.warn('[agent-chat] thread router answer not usable; the judge decides alone', { ...fields, call: 'subject' });
  return subjects;
}

/**
 * The model's judgment of a message over the chat's threads (`pool`, newest
 * first). Two calls side by side: the judge reads the newest threads, the
 * subject call reads every thread. The subject call's answers stand for all
 * of them; when it fails, the judge's own answers for the newest threads do.
 * Null when the judge's call gave no judgment.
 */
export async function routerJudge(
  message: { text: string; fileNames: string[] },
  pool: readonly RouterThread[],
  fields: Record<string, unknown>,
  deadline: number,
): Promise<{ judgment: RouterJudgment; subjects: boolean } | null> {
  const recent = pool.slice(0, ROUTER_THREADS_MAX);
  const [judgment, subjects] = await Promise.all([
    routerAnswer({ ...message, threads: recent }, fields, deadline),
    routerSubjectAnswer({ ...message, threads: [...pool] }, fields, deadline),
  ]);
  if (!judgment) return null;
  if (!subjects) return { judgment, subjects: false };
  const about = pool.map((thread, index) => ({ root: thread.root, p: subjects[index]! }));
  return { judgment: { ...judgment, about }, subjects: true };
}

/**
 * Where the router sends a plain message of `chatId`, or null when it has no
 * say: no usable key, an account inside the EU data boundary (also when that
 * read fails), no candidate thread, or a call that failed. `seq` is the
 * chat's newest message the decision saw. Never throws.
 */
export async function routeThread(input: {
  accountId: string;
  chatId: string;
  seq: number;
  text: string;
  fileNames: string[];
}): Promise<RouterDecision | null> {
  if (!threadRouterConfigured()) return null;
  const fields = { chat_id: input.chatId };
  try {
    if ((await accountDataBoundary(input.accountId)) !== null) return null;
    const pool = await routerPool(input.chatId, input.seq);
    if (pool.length === 0) return null;
    const started = Date.now();
    const judged = await routerJudge({ text: input.text, fileNames: input.fileNames }, pool, fields, started + THREAD_ROUTER_TIMEOUT_MS);
    if (!judged) return null;
    const { judgment } = judged;
    // The pool comes newest first.
    const decision = routerDecision(judgment, pool[0]?.root);
    logger.info('[agent-chat] thread router decided', {
      ...fields,
      decision: decision.kind,
      threads: pool.length,
      // False: the subject call failed, and the judge's answers for the newest threads stood in.
      subjects: judged.subjects,
      continues: judgment.continues,
      light: judgment.light,
      pick: judgment.pick.p,
      // The likeliest subject match, and how many threads are about the subject.
      about: Math.max(0, ...judgment.about.map((thread) => thread.p)),
      about_threads: judgment.about.filter((thread) => thread.p >= ROUTER_FITS_MIN).length,
      ms: Date.now() - started,
    });
    return decision;
  } catch (error) {
    logger.warn('[agent-chat] thread router skipped; the time rules decide', { ...fields, error: loggedError(error) });
    return null;
  }
}
