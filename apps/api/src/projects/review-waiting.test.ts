import { describe, expect, test } from 'bun:test';
import { notificationUrl } from '../notifications/push-payload';
import {
  DISMISS_AFTER_LAST_REMINDER_MS,
  dueStage,
  firstSeenToStore,
  isLowRiskReady,
  isReminderWindow,
  isWorkingDay,
  lastActivityAt,
  nextReviewClock,
  reviewWaitingDedupeKey,
  reviewWaitingText,
  stageRecipients,
  staleDismissDecision,
  waitingStage,
  workingDaysSince,
  type WaitingChange,
} from './review-waiting';

// A fake clock: every instant is written out. 2026-11-30 is a Monday.
const at = (iso: string) => new Date(iso);
const MON = '2026-11-30';
const PROJECT = '00000000-0000-4000-8000-00000000000a';
const PERSON = '00000000-0000-4000-8000-00000000000b';

function change(createdAt: string, metadata: Record<string, unknown> | null = {}): WaitingChange {
  return { crId: 'cr-1', createdAt: at(createdAt), headCommitSha: 'aaa', metadata };
}

describe('working days (UTC, Monday to Friday)', () => {
  test('Saturday and Sunday are not working days', () => {
    expect(isWorkingDay(at('2026-11-28T12:00:00Z'))).toBe(false);
    expect(isWorkingDay(at('2026-11-29T12:00:00Z'))).toBe(false);
    expect(isWorkingDay(at(`${MON}T00:00:00Z`))).toBe(true);
  });

  test('counts the weekdays begun after the activity day', () => {
    const monday = at(`${MON}T15:00:00Z`);
    expect(workingDaysSince(monday, at(`${MON}T23:59:00Z`))).toBe(0);
    expect(workingDaysSince(monday, at('2026-12-01T00:00:00Z'))).toBe(1);
    expect(workingDaysSince(monday, at('2026-12-02T10:00:00Z'))).toBe(2);
    expect(workingDaysSince(monday, at('2026-12-07T10:00:00Z'))).toBe(5);
  });

  test('a weekend does not count: activity on Friday is 1 on Monday, 2 on Tuesday', () => {
    const friday = at('2026-12-04T16:00:00Z');
    expect(workingDaysSince(friday, at('2026-12-06T10:00:00Z'))).toBe(0);
    expect(workingDaysSince(friday, at('2026-12-07T10:00:00Z'))).toBe(1);
    expect(workingDaysSince(friday, at('2026-12-08T10:00:00Z'))).toBe(2);
    expect(workingDaysSince(friday, at('2026-12-11T10:00:00Z'))).toBe(5);
  });

  test('long waits count 5 a week, and an instant before the activity counts 0', () => {
    expect(workingDaysSince(at(`${MON}T10:00:00Z`), at('2027-01-11T10:00:00Z'))).toBe(30);
    expect(workingDaysSince(at(`${MON}T10:00:00Z`), at('2026-11-01T10:00:00Z'))).toBe(0);
  });

  test('reminders go out on a working day between 09:00 and 17:00 UTC only', () => {
    expect(isReminderWindow(at(`${MON}T08:59:00Z`))).toBe(false);
    expect(isReminderWindow(at(`${MON}T09:00:00Z`))).toBe(true);
    expect(isReminderWindow(at(`${MON}T16:59:00Z`))).toBe(true);
    expect(isReminderWindow(at(`${MON}T17:00:00Z`))).toBe(false);
    expect(isReminderWindow(at('2026-12-05T10:00:00Z'))).toBe(false);
  });
});

describe('the clock: the last activity, never updated_at', () => {
  test('the newest of opened, changes asked, reopened, dismissed by the rule, and a new head', () => {
    expect(lastActivityAt(change(`${MON}T10:00:00Z`)).toISOString()).toBe(`${MON}T10:00:00.000Z`);
    const meta = {
      requested_changes: [{ text: 'x', by: PERSON, at: '2026-12-01T09:00:00Z' }, { at: 'not a date' }, null],
      reopened_at: '2026-12-02T09:00:00Z',
      auto_dismissed: { at: '2026-12-01T12:00:00Z' },
      review_clock: { heads: 'a|b', head_seen_at: '2026-12-01T13:00:00Z' },
    };
    expect(lastActivityAt(change(`${MON}T10:00:00Z`, meta)).toISOString()).toBe('2026-12-02T09:00:00.000Z');
  });

  test('a malformed or missing metadata reads as the open time', () => {
    expect(lastActivityAt(change(`${MON}T10:00:00Z`, null)).toISOString()).toBe(`${MON}T10:00:00.000Z`);
    expect(lastActivityAt(change(`${MON}T10:00:00Z`, { requested_changes: 'x', reopened_at: 5 })).toISOString()).toBe(`${MON}T10:00:00.000Z`);
  });

  test('the first look records the heads with no time; only a later move is activity', () => {
    const first = nextReviewClock(change(`${MON}T10:00:00Z`, { risk: { head_sha: 'bbb' } }), at('2026-12-01T10:00:00Z'));
    expect(first).toEqual({ heads: 'aaa|bbb', head_seen_at: null });
    expect(nextReviewClock(change(`${MON}T10:00:00Z`, { risk: { head_sha: 'bbb' }, review_clock: first }), at('2026-12-02T10:00:00Z'))).toBeNull();
    const moved = nextReviewClock(change(`${MON}T10:00:00Z`, { risk: { head_sha: 'ccc' }, review_clock: first }), at('2026-12-02T10:00:00Z'));
    expect(moved).toEqual({ heads: 'aaa|ccc', head_seen_at: '2026-12-02T10:00:00.000Z' });
  });
});

describe('which reminder is due', () => {
  const opened = `${MON}T10:00:00Z`;

  test('day 2, then day 5, then nothing', () => {
    expect(dueStage(change(opened), at('2026-12-01T10:00:00Z'))).toBe(0);
    expect(dueStage(change(opened), at('2026-12-02T10:00:00Z'))).toBe(2);
    const afterTwo = { review_reminders: { clock_at: `${MON}T10:00:00.000Z`, stage: 2, at: '2026-12-02T10:00:00Z' } };
    expect(dueStage(change(opened, afterTwo), at('2026-12-04T10:00:00Z'))).toBe(0);
    expect(dueStage(change(opened, afterTwo), at('2026-12-07T10:00:00Z'))).toBe(5);
    const afterFive = { review_reminders: { clock_at: `${MON}T10:00:00.000Z`, stage: 5, at: '2026-12-07T10:00:00Z' } };
    expect(dueStage(change(opened, afterFive), at('2026-12-21T10:00:00Z'))).toBe(0);
  });

  test('a change already 5 working days old with no reminder goes straight to day 5', () => {
    expect(dueStage(change(opened), at('2026-12-09T10:00:00Z'))).toBe(5);
  });

  test('new activity starts the stages over', () => {
    const meta = {
      review_reminders: { clock_at: `${MON}T10:00:00.000Z`, stage: 5, at: '2026-12-07T10:00:00Z' },
      requested_changes: [{ at: '2026-12-08T10:00:00Z' }],
    };
    expect(dueStage(change(opened, meta), at('2026-12-09T10:00:00Z'))).toBe(0);
    expect(dueStage(change(opened, meta), at('2026-12-10T10:00:00Z'))).toBe(2);
    expect(waitingStage(change(opened, meta), at('2026-12-15T10:00:00Z'))).toBe(5);
  });

  test('who hears: day 2 the session starter, day 5 also the people who can merge, each once', () => {
    expect(stageRecipients(0, PERSON, ['m1'])).toEqual([]);
    expect(stageRecipients(2, PERSON, ['m1'])).toEqual([PERSON]);
    expect(stageRecipients(5, PERSON, ['m1', PERSON])).toEqual([PERSON, 'm1']);
    expect(stageRecipients(5, null, ['m1'])).toEqual(['m1']);
  });

  test('one dedupe key per person, project and UTC day', () => {
    expect(reviewWaitingDedupeKey(PROJECT, PERSON, at(`${MON}T09:00:00Z`))).toBe(`review_waiting:${PROJECT}:${PERSON}:${MON}`);
    expect(reviewWaitingDedupeKey(PROJECT, PERSON, at(`${MON}T16:59:59Z`))).toBe(reviewWaitingDedupeKey(PROJECT, PERSON, at(`${MON}T09:00:00Z`)));
    expect(reviewWaitingDedupeKey(PROJECT, PERSON, at('2026-12-01T09:00:00Z'))).not.toBe(reviewWaitingDedupeKey(PROJECT, PERSON, at(`${MON}T09:00:00Z`)));
  });
});

describe('the reminder text', () => {
  test('counts the waiting changes and the low-risk ones', () => {
    expect(reviewWaitingText({ waiting: 3, lowReady: 2 })).toEqual({
      title: '3 changes are waiting for you',
      body: '2 are low risk and ready to merge. 1 needs a look.',
    });
    expect(reviewWaitingText({ waiting: 1, lowReady: 1 })).toEqual({ title: '1 change is waiting for you', body: '1 is low risk and ready to merge.' });
    expect(reviewWaitingText({ waiting: 1, lowReady: 0 })).toEqual({ title: '1 change is waiting for you', body: 'It needs a look.' });
    expect(reviewWaitingText({ waiting: 4, lowReady: 0 })).toEqual({ title: '4 changes are waiting for you', body: 'They need a look.' });
    expect(reviewWaitingText({ waiting: 4, lowReady: 1 }).body).toBe('1 is low risk and ready to merge. 3 need a look.');
  });

  test('low risk and ready needs both stored facts', () => {
    expect(isLowRiskReady({ risk: { level: 'low', ready: true } })).toBe(true);
    expect(isLowRiskReady({ risk: { level: 'low', ready: false } })).toBe(false);
    expect(isLowRiskReady({ risk: { level: 'medium', ready: true } })).toBe(false);
    expect(isLowRiskReady(null)).toBe(false);
  });

  test('the row opens the workspace Review page', () => {
    expect(notificationUrl({ notificationId: 'n1', projectId: PROJECT, sessionId: null, triggerSlug: null, kind: 'review_waiting' })).toBe(
      `/projects/${PROJECT}/review?notification=n1`,
    );
  });
});

describe('dismissing a change that waited too long', () => {
  const opened = `${MON}T10:00:00Z`;
  const on = { reminders: true, stale_dismiss_days: 7 };
  const dayFive = (sentAt: string) => ({ review_reminders: { clock_at: `${MON}T10:00:00.000Z`, stage: 5, at: sentAt } });

  test('after 7 days and a day after the day-5 reminder', () => {
    const meta = dayFive('2026-12-07T09:00:00Z');
    expect(staleDismissDecision(change(opened, meta), on, at('2026-12-07T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'reminder_pending' });
    expect(staleDismissDecision(change(opened, meta), on, at('2026-12-08T09:00:00Z'), false)).toEqual({ dismiss: true, afterDays: 7 });
    expect(DISMISS_AFTER_LAST_REMINDER_MS).toBe(24 * 60 * 60 * 1000);
  });

  test('never before stale_dismiss_days, never when it is off, never while the session works', () => {
    const meta = dayFive('2026-12-01T09:00:00Z');
    expect(staleDismissDecision(change(opened, meta), on, at('2026-12-07T09:59:00Z'), false)).toEqual({ dismiss: false, reason: 'not_stale' });
    expect(staleDismissDecision(change(opened, meta), { reminders: true, stale_dismiss_days: null }, at('2027-01-30T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'off' });
    expect(staleDismissDecision(change(opened, meta), on, at('2026-12-09T10:00:00Z'), true)).toEqual({ dismiss: false, reason: 'busy' });
  });

  test('a change a session opened itself is left to change-request-expiry while change_request_lifecycle is on', () => {
    const meta = { ...dayFive('2026-12-07T09:00:00Z'), opened_by_session: 'session-1' };
    const due = at('2026-12-08T09:00:00Z');
    expect(staleDismissDecision(change(opened, meta), on, due, false, true)).toEqual({ dismiss: false, reason: 'expiry_owns' });
    expect(staleDismissDecision(change(opened, meta), on, due, false, false)).toEqual({ dismiss: true, afterDays: 7 });
    expect(staleDismissDecision(change(opened, dayFive('2026-12-07T09:00:00Z')), on, due, false, true)).toEqual({ dismiss: true, afterDays: 7 });
  });

  test('with reminders on, no day-5 reminder for the current clock means no dismissal', () => {
    expect(staleDismissDecision(change(opened), on, at('2026-12-20T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'reminder_pending' });
    const stale = { review_reminders: { clock_at: '2026-11-01T10:00:00.000Z', stage: 5, at: '2026-11-08T10:00:00Z' } };
    expect(staleDismissDecision(change(opened, stale), on, at('2026-12-20T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'reminder_pending' });
  });

  test('with reminders off, age alone decides', () => {
    expect(staleDismissDecision(change(opened), { reminders: false, stale_dismiss_days: 7 }, at('2026-12-07T10:00:00Z'), false)).toEqual({ dismiss: true, afterDays: 7 });
  });

  test('a change a person reopened after the rule dismissed it is never dismissed again without a reopen time', () => {
    const meta = { ...dayFive('2026-12-07T09:00:00Z'), auto_dismissed: { at: '2026-12-08T09:00:00Z', after_days: 7 } };
    expect(staleDismissDecision(change(opened, meta), on, at('2027-02-01T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'reopened_by_person' });
    const reopened = { ...meta, reopened_at: '2026-12-09T09:00:00Z' };
    expect(staleDismissDecision(change(opened, reopened), { reminders: false, stale_dismiss_days: 7 }, at('2026-12-16T09:00:00Z'), false)).toEqual({ dismiss: true, afterDays: 7 });
  });
});

describe('turning the flag on over a backlog of old changes', () => {
  // Opened 30 days before the flag; the jobs first looked at it on Monday 2026-11-30 10:00.
  const old = '2026-10-31T10:00:00Z';
  const firstLook = `${MON}T10:00:00.000Z`;
  const seen = { review_first_seen_at: firstLook };
  const on = { reminders: true, stale_dismiss_days: 7 };

  test('the first look stores the time once', () => {
    expect(firstSeenToStore(change(old), at(firstLook))).toBe(firstLook);
    expect(firstSeenToStore(change(old, seen), at('2026-12-01T10:00:00Z'))).toBeNull();
  });

  test('no reminder at once: day 2 and day 5 count from the first look', () => {
    expect(dueStage(change(old, seen), at(`${MON}T11:00:00Z`))).toBe(0);
    expect(dueStage(change(old, seen), at('2026-12-01T10:00:00Z'))).toBe(0);
    expect(dueStage(change(old, seen), at('2026-12-02T10:00:00Z'))).toBe(2);
  });

  test('no dismissal before stale_dismiss_days after the first look, even with reminders off', () => {
    const off = { reminders: false, stale_dismiss_days: 7 };
    expect(staleDismissDecision(change(old, seen), off, at('2026-12-01T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'not_stale' });
    expect(staleDismissDecision(change(old, seen), off, at('2026-12-07T09:59:00Z'), false)).toEqual({ dismiss: false, reason: 'not_stale' });
    expect(staleDismissDecision(change(old, seen), off, at('2026-12-07T10:00:00Z'), false)).toEqual({ dismiss: true, afterDays: 7 });
    const dayFive = { ...seen, review_reminders: { clock_at: firstLook, stage: 5, at: '2026-12-07T09:00:00Z' } };
    expect(staleDismissDecision(change(old, dayFive), on, at('2026-12-07T10:00:00Z'), false)).toEqual({ dismiss: false, reason: 'reminder_pending' });
    expect(staleDismissDecision(change(old, dayFive), on, at('2026-12-08T09:00:00Z'), false)).toEqual({ dismiss: true, afterDays: 7 });
  });
});

