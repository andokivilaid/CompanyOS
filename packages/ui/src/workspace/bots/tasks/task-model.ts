import type { BotMessage, BotTask, BotTaskStatus } from '@kortix/sdk';

import { plainTextFromMarkdown } from '../../../markdown/inline-code-text';

/**
 * The pure rules of an Agent's tasks (flag `kortix_v2_ux`): the tone of a
 * task's status glyph, the groups of the Tasks panel and the order of their
 * rows, a task's thread, the wait for suggestions, the modifier key label and
 * the "Remind me" presets. No React, no I/O: `task-model.test.ts` reads them directly.
 */

/** The longest task title the API takes (`BOT_TASK_LIMITS.title_chars` in the API contract). */
export const TASK_TITLE_MAX = 200;

/** The tones of `STATUS_TEXT` (`@kortix/ui/status`). */
export type TaskTone = 'success' | 'warning' | 'destructive' | 'info' | 'neutral';

/** The tone of a status: its glyph and its status word. Color only means state. */
export function statusTone(status: BotTaskStatus): TaskTone {
  switch (status) {
    case 'needs_you':
      return 'warning';
    case 'ready_for_review':
      return 'success';
    case 'working':
      return 'info';
    case 'failed':
      return 'destructive';
    default:
      return 'neutral';
  }
}

/** The modifier key's label: ⌘ on Apple platforms, Ctrl elsewhere. */
export const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** A "Remind me" preset of a message's ⋯ menu. */
export interface RemindPreset {
  id: 'hour' | 'later' | 'tomorrow';
  /** When it fires. */
  at: Date;
}

/** "Later today" fires at this local hour, and is hidden from this hour minus two. */
const LATER_TODAY_HOUR = 19;
const TOMORROW_HOUR = 9;

/**
 * The presets at `now`, in local time: In 1 hour; Later today at 7:00 PM
 * (hidden from 5:00 PM on, when it is less than two hours away); Tomorrow at
 * 9:00 AM. Each carries its absolute time, which the menu shows on the right.
 */
export function remindPresets(now: Date): RemindPreset[] {
  const hour = new Date(now.getTime() + 60 * 60_000);
  const later = new Date(now);
  later.setHours(LATER_TODAY_HOUR, 0, 0, 0);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(TOMORROW_HOUR, 0, 0, 0);
  const presets: RemindPreset[] = [{ id: 'hour', at: hour }];
  if (now.getHours() < LATER_TODAY_HOUR - 2) presets.push({ id: 'later', at: later });
  presets.push({ id: 'tomorrow', at: tomorrow });
  return presets;
}

/** A list group, in the order the panel draws them: what waits on the person first, resting work last. */
export type TaskGroupId = 'needs_you' | 'failed' | 'ready' | 'working' | 'scheduled' | 'suggested' | 'done';

/** Suggestions sit under the open work and over Done: the All tab offers them without putting them first. */
export const TASK_GROUP_ORDER: readonly TaskGroupId[] = ['needs_you', 'failed', 'ready', 'working', 'scheduled', 'suggested', 'done'];

/** The group a task belongs to. A reminder row (`kind: 'reminder'`) is Scheduled until it fired, then Done. */
export function groupOf(task: Pick<BotTask, 'kind' | 'status'>): TaskGroupId {
  if (task.kind === 'reminder') return task.status === 'done' ? 'done' : 'scheduled';
  switch (task.status) {
    case 'needs_you':
      return 'needs_you';
    case 'failed':
      return 'failed';
    case 'ready_for_review':
      return 'ready';
    case 'working':
      return 'working';
    case 'scheduled':
      return 'scheduled';
    case 'suggested':
      return 'suggested';
    default:
      return 'done';
  }
}

const time = (iso: string | null | undefined): number => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * A group's own order. Scheduled: the next fire first. Working: the newest
 * first, so a task just added sits at the top where the field put it. Done:
 * the latest close first. Every other group: the latest change first. Ties
 * break on `task_id`, so the order never flickers between two reads.
 */
export function compareInGroup(group: TaskGroupId, a: BotTask, b: BotTask): number {
  let diff = 0;
  if (group === 'scheduled') diff = (time(a.next_at) || Infinity) - (time(b.next_at) || Infinity);
  else if (group === 'working') diff = time(b.created_at) - time(a.created_at);
  else if (group === 'done') diff = time(b.done_at ?? b.archived_at ?? b.updated_at) - time(a.done_at ?? a.archived_at ?? a.updated_at);
  else diff = time(b.updated_at) - time(a.updated_at);
  if (Number.isNaN(diff) || diff === 0) return a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0;
  return diff;
}

export interface TaskGroup {
  id: TaskGroupId;
  tasks: BotTask[];
}

/**
 * The groups of one list, in `TASK_GROUP_ORDER`, each sorted. An empty group
 * is not returned. A task that appears twice (the open and the done read
 * overlap for a moment after Mark as done) is kept once, from its latest
 * `updated_at`.
 */
export function groupTasks(tasks: readonly BotTask[]): TaskGroup[] {
  const byId = new Map<string, BotTask>();
  for (const task of tasks) {
    const seen = byId.get(task.task_id);
    if (!seen || time(task.updated_at) >= time(seen.updated_at)) byId.set(task.task_id, task);
  }
  const buckets = new Map<TaskGroupId, BotTask[]>();
  for (const task of byId.values()) {
    const id = groupOf(task);
    const list = buckets.get(id);
    if (list) list.push(task);
    else buckets.set(id, [task]);
  }
  return TASK_GROUP_ORDER.flatMap((id) => {
    const list = buckets.get(id);
    return list && list.length > 0 ? [{ id, tasks: [...list].sort((a, b) => compareInGroup(id, a, b)) }] : [];
  });
}

/**
 * The time slot of a row, in the locale's narrow units: "now", "9m", "3h",
 * "2d", "5w" in English ("jetzt", "9min", "3h", "2d", "5W" in German). Pure;
 * `now` in ms. A future time (a clock skew) reads as "now".
 */
export function shortAge(iso: string | null | undefined, now: number, locale = 'en'): string {
  const at = time(iso);
  if (!at) return '';
  const unit = (value: number, name: 'minute' | 'hour' | 'day' | 'week') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(value);
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' }).format(0, 'second');
  if (minutes < 60) return unit(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return unit(days, 'day');
  return unit(Math.floor(days / 7), 'week');
}

/** A quick-add title: the text trimmed, whitespace runs folded to one space, at most `max` characters. Empty: nothing to add. */
export function quickAddTitle(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** The parts of a conversation item the task thread reads. */
type ThreadItem = { kind: string; key: string; text?: string };

/**
 * The task's thread under its result. The first person message is the
 * task's own brief, and the first turn ends in the report the result bubble
 * shows: the thread starts at the first person message after the Bot spoke
 * (the first reply).
 * `showReport`: false when the thread's own last Bot message already says
 * the report, so it is not drawn twice. `pending`: the reply bubbles the
 * transcript does not hold yet (matched by message id).
 */
export function taskThread<T extends ThreadItem, B extends { message_id: string }>(
  items: readonly T[],
  report: string | null | undefined,
  bubbles: readonly B[] = [],
): { replies: T[]; showReport: boolean; pending: B[] } {
  // The first person message after the Bot has said anything: the brief (when the log shows it) comes before the first turn.
  const firstSaid = items.findIndex((item) => item.kind !== 'person');
  const start = firstSaid < 0 ? -1 : items.findIndex((item, index) => index > firstSaid && item.kind === 'person');
  const replies = start < 0 ? [] : items.slice(start);
  const said = (report ?? '').trim();
  const lastBot = [...replies].reverse().find((item) => item.kind === 'bot');
  const showReport = !!said && !(lastBot?.text && lastBot.text.trim() === said);
  const held = new Set(items.filter((item) => item.kind === 'person').map((item) => item.key));
  return { replies, showReport, pending: bubbles.filter((bubble) => !held.has(bubble.message_id)) };
}

/** `text`, unless it only repeats `title` (case, spacing and a closing full stop aside). */
export function differentFrom(title: string, text: string | null | undefined): string | null {
  const flat = (value: string) => value.replace(/\s+/g, ' ').trim().replace(/[.!?]$/, '').toLowerCase();
  return text && flat(text) !== flat(title) ? text : null;
}

/** Why a Bot suggests a task: the first line of its brief, when it says more than the title. */
export function suggestionReason(task: Pick<BotTask, 'title' | 'brief'>): string | null {
  const line = (task.brief ?? '').split('\n').find((part) => part.trim())?.replace(/\s+/g, ' ').trim();
  return differentFrom(task.title, line);
}

/** No new suggestion for this long after the first one: the Bot is done looking. */
export const SUGGESTION_QUIET_MS = 20_000;

/** After the Bot answered in the chat, the list is read once more (it re-reads every 5 s): then the wait is over. */
export const SUGGESTION_ANSWER_SETTLE_MS = 6_000;

/**
 * The wait for a Bot's suggestions is over at `now`:
 * `SUGGESTION_ANSWER_SETTLE_MS` after the Bot answered the request in its
 * chat (`answeredAt`, 0 when it has not, or when the chat is not on screen),
 * else `SUGGESTION_QUIET_MS` after the list last grew (`grewAt`, 0 when it
 * has not since the request), or `waitMs` after the request with nothing new.
 */
export function suggestionWaitOver(requestedAt: number, grewAt: number, now: number, waitMs: number, answeredAt = 0): boolean {
  if (answeredAt >= requestedAt && answeredAt > 0) return now - answeredAt > SUGGESTION_ANSWER_SETTLE_MS;
  return grewAt > requestedAt ? now - grewAt > SUGGESTION_QUIET_MS : now - requestedAt > waitMs;
}

/** The Bot's newest post in its chat: its place in the chat and when the server stored it. */
export interface BotPostMark {
  seq: number;
  at: number;
}

/** The newest post a Bot wrote in its chat, or null when it wrote none. */
export function newestBotPost(messages: readonly { author: string; seq: number; created_at: string }[]): BotPostMark | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.author === 'agent') return { seq: message.seq, at: Date.parse(message.created_at) };
  }
  return null;
}

/** A post this much older than the request is history that loaded late, never the answer (the two clocks differ by less). */
const ANSWER_CLOCK_SLACK_MS = 60_000;

/**
 * The Bot answered the request: it posted after `baseSeq` (its newest post
 * when the page asked), and the post is from the time of the request.
 */
export function botAnsweredSince(post: BotPostMark | null, baseSeq: number, requestedAt: number): boolean {
  return !!post && post.seq > baseSeq && post.at > requestedAt - ANSWER_CLOCK_SLACK_MS;
}

/** What the Agent said about the look the person asked for at `requestedAt`, as plain text; null while it said nothing. Pure. */
export function suggestionAnswer(messages: readonly Pick<BotMessage, 'origin' | 'text' | 'created_at'>[], requestedAt: number | null): string | null {
  if (requestedAt === null) return null;
  const answer = messages.findLast((message) => message.origin?.kind === 'suggestions' && Date.parse(message.created_at) > requestedAt - ANSWER_CLOCK_SLACK_MS);
  return (answer && plainTextFromMarkdown(answer.text).trim()) || null;
}
