/**
 * Proposed changes (open change requests) that wait for review: the pure
 * rules of the reminder job and the dismiss job (flag `review_automation`).
 * No I/O here; `review-waiting-tick.ts` reads the rows and acts.
 *
 * The clock. A change waits from its last activity: the newest of
 *   - `created_at` (opened),
 *   - `metadata.requested_changes[].at` (a person asked for changes),
 *   - `metadata.reopened_at` (reopened; written by the reopen service when present),
 *   - `metadata.auto_dismissed.at` (dismissed by the rule; a reopen follows it),
 *   - `metadata.review_clock.head_seen_at` (the jobs saw a new head commit),
 *   - `metadata.review_first_seen_at` (the first time a job looked at the
 *     change). Turning the flag on over a backlog of old changes starts every
 *     one of them at day 0: nothing is reminded or dismissed at once.
 * Never `updated_at`: a read of the change bumps it.
 *
 * Working days are Monday to Friday in UTC. A change waits `n` working days
 * when `n` weekdays have begun since the UTC day of its last activity.
 *
 * Reminders. On working day 2 the person who started the change's session
 * hears about it; on working day 5 also the people who can merge. Then the
 * reminders stop. A reminder is sent only on a working day, between 09:00 and
 * 17:00 UTC, and at most once per person, project and UTC day: the inbox
 * dedupe key is the state (`review_waiting:<project>:<person>:<utc-day>`).
 * Which stage a change already had lives on the change,
 * `metadata.review_reminders = { clock_at, stage, at }`; new activity starts
 * the stages over.
 *
 * Dismissal. A change with no activity for `stale_dismiss_days` calendar days
 * is dismissed (closed; the work is kept and Reopen brings it back), only
 * after its day-5 reminder went out at least a day earlier (or reminders are
 * off), and never while its session works. With reminders on and the default
 * 7 days, the dismissal lands on calendar day 8: the day-5 reminder goes out on
 * calendar day 7 and the person gets one full day of notice. Reopen starts
 * the wait over (`reopened_at`). Age never merges anything.
 */
import type { ReviewPolicy } from './review-policy';

/** `OPENED_BY_SESSION_KEY` of change-requests.ts, repeated so this module stays pure (no database import). */
const OPENED_BY_SESSION_KEY = 'opened_by_session';

export const REVIEW_WAITING_KIND = 'review_waiting' as const;
/** The working-day marks of a wait that send a reminder. */
export const REMINDER_STAGES = [2, 5] as const;
export type ReminderStage = (typeof REMINDER_STAGES)[number];
/** UTC hours in which a reminder may go out: [from, to). */
export const REMINDER_SEND_HOURS_UTC = { from: 9, to: 17 } as const;
/** The day-5 reminder goes out at least this long before the change is dismissed. */
export const DISMISS_AFTER_LAST_REMINDER_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReviewReminderState {
  /** The last-activity time the stages count from (ISO). */
  clock_at: string;
  stage: ReminderStage;
  /** When that stage was sent (ISO). */
  at: string;
}

export interface ReviewClockState {
  /** The head commits last seen, `<head_commit_sha>|<risk.head_sha>`. */
  heads: string;
  /** When the jobs first saw `heads` change (ISO); null when only ever seen once. */
  head_seen_at: string | null;
}

export interface AutoDismissed {
  at: string;
  after_days: number;
  /** The rule that acted. */
  by_rule: 'review_policy.stale_dismiss_days';
  /** The person the close was recorded for (`closed_by`). */
  closed_as: string;
}

/** The fields of a change request the rules read. */
export interface WaitingChange {
  crId: string;
  createdAt: Date;
  headCommitSha: string | null;
  metadata: Record<string, unknown> | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function time(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** `YYYY-MM-DD` of `at` in UTC. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Monday to Friday, in UTC. */
export function isWorkingDay(at: Date): boolean {
  const day = at.getUTCDay();
  return day !== 0 && day !== 6;
}

/** Midnight UTC of the day of `ms`. */
const dayStart = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

/**
 * Working days that have begun after the UTC day of `from`, up to and
 * including the UTC day of `now`. Activity on Monday: Tuesday is 1, Wednesday
 * is 2. Activity on Friday: Monday is 1. Zero when `now` is not after `from`'s day.
 */
export function workingDaysSince(from: Date, now: Date): number {
  const first = dayStart(from.getTime()) + DAY_MS;
  const last = dayStart(now.getTime());
  if (last < first) return 0;
  const days = Math.round((last - first) / DAY_MS) + 1;
  const weeks = Math.floor(days / 7);
  let count = weeks * 5;
  for (let i = weeks * 7; i < days; i += 1) {
    if (isWorkingDay(new Date(first + i * DAY_MS))) count += 1;
  }
  return count;
}

/** The head commits a change names now: the column and the risk record's head. */
export function headsOf(change: Pick<WaitingChange, 'headCommitSha' | 'metadata'>): string {
  const riskHead = record(change.metadata?.risk)?.head_sha;
  return `${change.headCommitSha ?? ''}|${typeof riskHead === 'string' ? riskHead : ''}`;
}

export function reviewClockOf(metadata: Record<string, unknown> | null): ReviewClockState | null {
  const raw = record(metadata?.review_clock);
  if (!raw || typeof raw.heads !== 'string') return null;
  return { heads: raw.heads, head_seen_at: typeof raw.head_seen_at === 'string' ? raw.head_seen_at : null };
}

/**
 * The clock record to store when the jobs look at a change now, or null when
 * the stored one is still right. The first look records the heads without a
 * time (a head seen once is no activity); a later change of heads is activity now.
 */
export function nextReviewClock(change: Pick<WaitingChange, 'headCommitSha' | 'metadata'>, now: Date): ReviewClockState | null {
  const heads = headsOf(change);
  const stored = reviewClockOf(change.metadata);
  if (!stored) return { heads, head_seen_at: null };
  if (stored.heads === heads) return null;
  return { heads, head_seen_at: now.toISOString() };
}

/** `review_first_seen_at` to store when a job looks at a change for the first time, or null when it is stored. */
export function firstSeenToStore(change: Pick<WaitingChange, 'metadata'>, now: Date): string | null {
  return time(change.metadata?.review_first_seen_at) === null ? now.toISOString() : null;
}

/** The last activity of a change (see the module comment). */
export function lastActivityAt(change: WaitingChange): Date {
  const meta = change.metadata ?? {};
  let latest = change.createdAt.getTime();
  const consider = (ms: number | null) => {
    if (ms !== null && ms > latest) latest = ms;
  };
  const requested = meta.requested_changes;
  if (Array.isArray(requested)) for (const entry of requested) consider(time(record(entry)?.at));
  consider(time(meta.reopened_at));
  consider(time(record(meta.auto_dismissed)?.at));
  consider(time(reviewClockOf(change.metadata)?.head_seen_at));
  consider(time(meta.review_first_seen_at));
  return new Date(latest);
}

export function reminderStateOf(metadata: Record<string, unknown> | null): ReviewReminderState | null {
  const raw = record(metadata?.review_reminders);
  if (!raw || typeof raw.clock_at !== 'string' || typeof raw.at !== 'string') return null;
  if (raw.stage !== 2 && raw.stage !== 5) return null;
  return { clock_at: raw.clock_at, stage: raw.stage, at: raw.at };
}

/** The stage already sent for the current clock, or 0. */
export function sentStage(change: WaitingChange): 0 | ReminderStage {
  const state = reminderStateOf(change.metadata);
  if (!state) return 0;
  return time(state.clock_at) === lastActivityAt(change).getTime() ? state.stage : 0;
}

/** May a reminder go out at `now`: a working day, inside the send hours (UTC). */
export function isReminderWindow(now: Date): boolean {
  const hour = now.getUTCHours();
  return isWorkingDay(now) && hour >= REMINDER_SEND_HOURS_UTC.from && hour < REMINDER_SEND_HOURS_UTC.to;
}

/**
 * The stage a change reaches now and has not had yet, or 0. A change already
 * 5 working days old that never had a reminder goes straight to 5.
 */
export function dueStage(change: WaitingChange, now: Date): 0 | ReminderStage {
  const waited = workingDaysSince(lastActivityAt(change), now);
  const reached: 0 | ReminderStage = waited >= 5 ? 5 : waited >= 2 ? 2 : 0;
  return reached > sentStage(change) ? reached : 0;
}

/** The stage a change waits at now, sent or not: who hears about it in a summary. */
export function waitingStage(change: WaitingChange, now: Date): 0 | ReminderStage {
  const waited = workingDaysSince(lastActivityAt(change), now);
  return waited >= 5 ? 5 : waited >= 2 ? 2 : 0;
}

/** The inbox dedupe key: one reminder per person, project and UTC day. */
export function reviewWaitingDedupeKey(projectId: string, userId: string, now: Date): string {
  return `${REVIEW_WAITING_KIND}:${projectId}:${userId}:${utcDay(now)}`;
}

/** A change counts as "low risk and ready" when its stored risk says both. */
export function isLowRiskReady(metadata: Record<string, unknown> | null): boolean {
  const risk = record(metadata?.risk);
  return risk?.level === 'low' && risk.ready === true;
}

/**
 * The reminder text. English: the inbox stores one text per row.
 * "3 changes are waiting for you" / "2 are low risk and ready to merge. 1 needs a look."
 */
export function reviewWaitingText(counts: { waiting: number; lowReady: number }): { title: string; body: string } {
  const { waiting } = counts;
  const lowReady = Math.min(Math.max(counts.lowReady, 0), waiting);
  const other = waiting - lowReady;
  const title = waiting === 1 ? '1 change is waiting for you' : `${waiting} changes are waiting for you`;
  const parts: string[] = [];
  if (lowReady > 0) parts.push(`${lowReady} ${lowReady === 1 ? 'is' : 'are'} low risk and ready to merge.`);
  if (other > 0) parts.push(lowReady > 0 ? `${other} ${other === 1 ? 'needs' : 'need'} a look.` : waiting === 1 ? 'It needs a look.' : 'They need a look.');
  return { title, body: parts.join(' ') };
}

/** Who hears about one change at a stage: the session starter, and at 5 the people who can merge. Pure. */
export function stageRecipients(stage: 0 | ReminderStage, starter: string | null, mergers: readonly string[]): string[] {
  if (stage === 0) return [];
  const out = new Set<string>();
  if (starter) out.add(starter);
  if (stage === 5) for (const id of mergers) out.add(id);
  return [...out];
}

export type DismissDecision =
  | { dismiss: true; afterDays: number }
  | { dismiss: false; reason: 'off' | 'not_stale' | 'reminder_pending' | 'busy' | 'reopened_by_person' | 'expiry_owns' };

/**
 * Should the dismiss job close this change now? `busy`: its origin session
 * works now. `lifecycleOn`: the project flag `change_request_lifecycle` is on,
 * so the worker job change-request-expiry closes a change an agent session
 * opened itself (`metadata.opened_by_session`) after 7 days without activity:
 * that change is never dismissed here, so one change has one closer. Pure.
 */
export function staleDismissDecision(
  change: WaitingChange,
  policy: Pick<ReviewPolicy, 'reminders' | 'stale_dismiss_days'>,
  now: Date,
  busy: boolean,
  lifecycleOn = false,
): DismissDecision {
  const days = policy.stale_dismiss_days;
  if (days === null) return { dismiss: false, reason: 'off' };
  const meta = change.metadata ?? {};
  if (lifecycleOn && typeof meta[OPENED_BY_SESSION_KEY] === 'string') return { dismiss: false, reason: 'expiry_owns' };
  // Dismissed by the rule before, then reopened by a person, with no record of
  // when: the person wants it open. Never dismiss it again.
  if (record(meta.auto_dismissed) && time(meta.reopened_at) === null) return { dismiss: false, reason: 'reopened_by_person' };
  const activity = lastActivityAt(change).getTime();
  if (now.getTime() - activity < days * DAY_MS) return { dismiss: false, reason: 'not_stale' };
  if (policy.reminders) {
    const state = reminderStateOf(change.metadata);
    const sent = state && state.stage === 5 && time(state.clock_at) === activity ? time(state.at) : null;
    if (sent === null || now.getTime() - sent < DISMISS_AFTER_LAST_REMINDER_MS) return { dismiss: false, reason: 'reminder_pending' };
  }
  if (busy) return { dismiss: false, reason: 'busy' };
  return { dismiss: true, afterDays: days };
}
