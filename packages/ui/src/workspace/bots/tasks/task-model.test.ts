import type { BotTask } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import {
  differentFrom,
  groupOf,
  groupTasks,
  quickAddTitle,
  remindPresets,
  shortAge,
  statusTone,
  botAnsweredSince,
  newestBotPost,
  suggestionAnswer,
  SUGGESTION_ANSWER_SETTLE_MS,
  SUGGESTION_QUIET_MS,
  suggestionReason,
  suggestionWaitOver,
  taskThread,
} from './task-model';

const task = (id: string, extra: Partial<BotTask> = {}): BotTask => ({
  kind: 'task',
  task_id: id,
  bot_id: 'kortix',
  title: `Task ${id}`,
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'working',
  session_id: `session-${id}`,
  run_id: `run-${id}`,
  current_step: null,
  steps: [],
  summary: null,
  next_at: null,
  created_at: '2026-12-11T10:00:00.000Z',
  updated_at: '2026-12-11T10:00:00.000Z',
  started_at: '2026-12-11T10:00:00.000Z',
  done_at: null,
  archived_at: null,
  ...extra,
});

describe('groups', () => {
  test('what waits on the person comes first, resting work last; an empty group is not drawn', () => {
    const groups = groupTasks([
      task('w', { status: 'working' }),
      task('d', { status: 'done', state: 'done', done_at: '2026-12-11T11:00:00.000Z' }),
      task('r', { status: 'ready_for_review' }),
      task('n', { status: 'needs_you' }),
      task('s', { status: 'scheduled', next_at: '2026-12-12T09:00:00.000Z' }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['needs_you', 'ready', 'working', 'scheduled', 'done']);
  });

  test('a suggestion has its own group, under the open work and over Done', () => {
    const groups = groupTasks([
      task('d', { status: 'done', state: 'done', done_at: '2026-12-11T11:00:00.000Z' }),
      task('g', { status: 'suggested', state: 'suggested' }),
      task('w', { status: 'working' }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['working', 'suggested', 'done']);
  });

  test('a failed task is its own attention group, after Needs you', () => {
    expect(groupTasks([task('r', { status: 'ready_for_review' }), task('f', { status: 'failed' })]).map((group) => group.id)).toEqual([
      'failed',
      'ready',
    ]);
  });

  test('a chat reminder is Scheduled; an archived task rests with Done', () => {
    expect(groupOf({ kind: 'reminder', status: 'working' })).toBe('scheduled');
    expect(groupOf({ kind: 'reminder', status: 'done' })).toBe('done');
    expect(groupOf({ kind: 'task', status: 'archived' })).toBe('done');
  });

  test('a task just added sits at the top of Working', () => {
    const [working] = groupTasks([
      task('old', { created_at: '2026-12-11T09:00:00.000Z' }),
      task('new', { created_at: '2026-12-11T10:30:00.000Z' }),
    ]);
    expect(working!.tasks.map((row) => row.task_id)).toEqual(['new', 'old']);
  });

  test('Scheduled reads by the next fire, Ready by the latest change, ties by id', () => {
    const groups = groupTasks([
      task('late', { status: 'scheduled', next_at: '2026-12-12T09:00:00.000Z' }),
      task('soon', { status: 'scheduled', next_at: '2026-12-11T16:06:00.000Z' }),
      task('r1', { status: 'ready_for_review', updated_at: '2026-12-11T09:00:00.000Z' }),
      task('r3', { status: 'ready_for_review', updated_at: '2026-12-11T11:00:00.000Z' }),
      task('r2', { status: 'ready_for_review', updated_at: '2026-12-11T11:00:00.000Z' }),
    ]);
    expect(groups.find((group) => group.id === 'scheduled')!.tasks.map((row) => row.task_id)).toEqual(['soon', 'late']);
    expect(groups.find((group) => group.id === 'ready')!.tasks.map((row) => row.task_id)).toEqual(['r2', 'r3', 'r1']);
  });

  test('a task in both reads (open and done) shows once, as its latest copy', () => {
    const groups = groupTasks([
      task('a', { status: 'ready_for_review', updated_at: '2026-12-11T10:00:00.000Z' }),
      task('a', { status: 'done', state: 'done', updated_at: '2026-12-11T10:05:00.000Z' }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['done']);
  });

  test('status tones: color only for live and attention states', () => {
    expect(statusTone('needs_you')).toBe('warning');
    expect(statusTone('ready_for_review')).toBe('success');
    expect(statusTone('working')).toBe('info');
    expect(statusTone('failed')).toBe('destructive');
    expect(statusTone('scheduled')).toBe('neutral');
    expect(statusTone('done')).toBe('neutral');
  });
});

describe('row text', () => {
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  test('the time slot is short: now, minutes, hours, days, weeks', () => {
    expect(shortAge('2026-12-11T11:59:40.000Z', now)).toBe('now');
    expect(shortAge('2026-12-11T11:51:00.000Z', now)).toBe('9m');
    expect(shortAge('2026-12-11T09:00:00.000Z', now)).toBe('3h');
    expect(shortAge('2026-12-09T12:00:00.000Z', now)).toBe('2d');
    expect(shortAge('2026-11-20T12:00:00.000Z', now)).toBe('3w');
    expect(shortAge('2026-12-11T12:05:00.000Z', now)).toBe('now');
    expect(shortAge(null, now)).toBe('');
  });

  test('uses the requested locale for narrow age units and now', () => {
    // ICU versions disagree on abbreviations (e.g. "9min" and "9 Min.").
    const germanMinutes = new Intl.NumberFormat('de', { style: 'unit', unit: 'minute', unitDisplay: 'narrow' });
    const germanNow = new Intl.RelativeTimeFormat('de', { numeric: 'auto', style: 'narrow' });
    const frenchDays = new Intl.NumberFormat('fr', { style: 'unit', unit: 'day', unitDisplay: 'narrow' });
    expect(shortAge('2026-12-11T11:51:00.000Z', now, 'de')).toBe(germanMinutes.format(9));
    expect(shortAge('2026-12-11T11:59:40.000Z', now, 'de')).toBe(germanNow.format(0, 'second'));
    expect(shortAge('2026-12-09T12:00:00.000Z', now, 'fr')).toBe(frenchDays.format(2));
  });

  test('a quick-add title folds whitespace and caps the length', () => {
    expect(quickAddTitle('  remind me   in 30 sec \n', 200)).toBe('remind me in 30 sec');
    expect(quickAddTitle('   ', 200)).toBe('');
    expect(quickAddTitle('abcdef', 3)).toBe('abc');
  });
});

describe('remind me presets', () => {
  test('at 4 PM: in 1 hour, later today at 7 PM, tomorrow at 9 AM', () => {
    const now = new Date(2026, 11, 11, 16, 3, 0);
    const presets = remindPresets(now);
    expect(presets.map((preset) => preset.id)).toEqual(['hour', 'later', 'tomorrow']);
    expect(presets[0]!.at.getTime() - now.getTime()).toBe(60 * 60_000);
    expect([presets[1]!.at.getHours(), presets[1]!.at.getMinutes(), presets[1]!.at.getDate()]).toEqual([19, 0, 11]);
    expect([presets[2]!.at.getHours(), presets[2]!.at.getDate()]).toEqual([9, 12]);
  });

  test('from 5 PM "Later today" is hidden', () => {
    expect(remindPresets(new Date(2026, 11, 11, 17, 0, 0)).map((preset) => preset.id)).toEqual(['hour', 'tomorrow']);
  });

  test('tomorrow crosses a month end', () => {
    const tomorrow = remindPresets(new Date(2026, 11, 31, 10, 0, 0)).at(-1)!.at;
    expect([tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate()]).toEqual([2027, 0, 1]);
  });
});

describe('thread', () => {
  const items = [
    { kind: 'person', key: 'm-brief', text: 'Plan the rework' },
    { kind: 'bot', key: 'b1', text: 'The plan has 12 steps.' },
    { kind: 'person', key: 'm-reply', text: 'Shorter please' },
    { kind: 'bot', key: 'b2', text: 'Here it is in 5 steps.' },
  ];

  test('the brief and the first turn stay out: the result bubble says the report', () => {
    const thread = taskThread(items.slice(0, 2), 'The plan has 12 steps.');
    expect(thread.replies).toEqual([]);
    expect(thread.showReport).toBe(true);
  });

  test('a reply starts the thread; a report the thread already says is not drawn twice', () => {
    const thread = taskThread(items, 'Here it is in 5 steps.');
    expect(thread.replies.map((item) => item.key)).toEqual(['m-reply', 'b2']);
    expect(thread.showReport).toBe(false);
  });

  test('a log without the brief still starts at the first reply after the Bot spoke', () => {
    expect(taskThread(items.slice(1), null).replies.map((item) => item.key)).toEqual(['m-reply', 'b2']);
  });

  test('a reply bubble leaves once the transcript holds its message', () => {
    const bubbles = [{ message_id: 'm-reply' }, { message_id: 'm-new' }];
    expect(taskThread(items, null, bubbles).pending).toEqual([{ message_id: 'm-new' }]);
  });
});

describe('suggestions', () => {
  test('a line that only repeats the title is dropped (case, spacing and a closing full stop aside)', () => {
    expect(differentFrom('Reply to the review', ' reply to  the review. ')).toBeNull();
    expect(differentFrom('Reply to the review', 'Two comments wait since Monday')).toBe('Two comments wait since Monday');
    expect(differentFrom('Reply to the review', null)).toBeNull();
  });

  test('the reason is the first line of the brief that says more than the title', () => {
    expect(suggestionReason({ title: 'Fix the login test', brief: '\n  It failed 3 runs in a row.\nSteps: …' })).toBe('It failed 3 runs in a row.');
    expect(suggestionReason({ title: 'Fix the login test', brief: 'Fix the login test.' })).toBeNull();
    expect(suggestionReason({ title: 'Fix the login test', brief: '' })).toBeNull();
  });

  test('the wait ends a quiet interval after the last new suggestion, or after the full wait with none', () => {
    const wait = 120_000;
    expect(suggestionWaitOver(1_000, 0, 1_000 + wait, wait)).toBe(false);
    expect(suggestionWaitOver(1_000, 0, 1_001 + wait, wait)).toBe(true);
    // The list grew 5 s after the request: the wait now ends on the quiet interval, not the full wait.
    expect(suggestionWaitOver(1_000, 6_000, 6_000 + SUGGESTION_QUIET_MS, wait)).toBe(false);
    expect(suggestionWaitOver(1_000, 6_000, 6_001 + SUGGESTION_QUIET_MS, wait)).toBe(true);
    // Growth from before the request does not count.
    expect(suggestionWaitOver(10_000, 6_000, 40_000, wait)).toBe(false);
  });

  test('the wait ends one list read after the Bot answered in its chat, whatever the list did', () => {
    const wait = 120_000;
    // Answered 9 s after the request with nothing new: over 6 s later, not after the full wait.
    expect(suggestionWaitOver(1_000, 0, 10_000 + SUGGESTION_ANSWER_SETTLE_MS, wait, 10_000)).toBe(false);
    expect(suggestionWaitOver(1_000, 0, 10_001 + SUGGESTION_ANSWER_SETTLE_MS, wait, 10_000)).toBe(true);
    // The list grew, then the Bot answered: the answer ends it before the quiet interval does.
    expect(suggestionWaitOver(1_000, 8_000, 10_001 + SUGGESTION_ANSWER_SETTLE_MS, wait, 10_000)).toBe(true);
    // An answer from before the request is not this request's.
    expect(suggestionWaitOver(20_000, 0, 30_000, wait, 10_000)).toBe(false);
  });

  test('the Bot answered when it posted after its newest post at the request, at the time of the request', () => {
    const at = (iso: string) => Date.parse(iso);
    const messages = [
      { author: 'person', seq: 1, created_at: '2026-12-12T09:00:00.000Z' },
      { author: 'agent', seq: 2, created_at: '2026-12-12T09:00:05.000Z' },
      { author: 'person', seq: 3, created_at: '2026-12-12T09:10:00.000Z' },
    ];
    expect(newestBotPost(messages)).toEqual({ seq: 2, at: at('2026-12-12T09:00:05.000Z') });
    expect(newestBotPost([messages[0]!])).toBeNull();
    const requestedAt = at('2026-12-12T09:10:30.000Z');
    // Nothing new since the request.
    expect(botAnsweredSince(newestBotPost(messages), 2, requestedAt)).toBe(false);
    expect(botAnsweredSince(null, 0, requestedAt)).toBe(false);
    // The answer: a later post, stored around the request (the server's clock may run behind).
    expect(botAnsweredSince({ seq: 4, at: at('2026-12-12T09:10:41.000Z') }, 2, requestedAt)).toBe(true);
    expect(botAnsweredSince({ seq: 4, at: at('2026-12-12T09:10:10.000Z') }, 2, requestedAt)).toBe(true);
    // History that loaded after the request (the chat had no page yet): old posts are no answer.
    expect(botAnsweredSince({ seq: 2, at: at('2026-12-12T09:00:05.000Z') }, 0, requestedAt)).toBe(false);
  });
});

test('suggestionAnswer: what the Agent said about this request, never an older look or another message', () => {
  const said = (text: string, created_at: string, kind?: 'suggestions') => ({ text, created_at, origin: kind ? { kind, id: null, label: null } : null });
  const messages = [said('An older look.', '2026-12-12T08:00:00.000Z', 'suggestions'), said('Nothing **new** in Mail.', '2026-12-12T09:00:30.000Z', 'suggestions'), said('Done.', '2026-12-12T09:00:40.000Z')];
  const asked = Date.parse('2026-12-12T09:00:00.000Z');
  expect(suggestionAnswer(messages, asked)).toBe('Nothing new in Mail.');
  expect(suggestionAnswer(messages.slice(0, 1), asked)).toBeNull();
  expect(suggestionAnswer(messages, null)).toBeNull();
});
