import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ScheduledTriggerCall, SchedulingState, UnifiedTrigger, WorkspaceSchedulingState } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';

import { SessionSchedulingPauseCard } from './scheduling-pause-card';

const PROJECT = 'synthetic-project';
const LOOP = 'reminder.0123456789ab';
const LIVE: WorkspaceSchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  can_resume_account: true,
  can_resume_project: true,
  can_exempt: true,
};
// The call's own state: an agent's credential, so every right reads false.
const REPORTED: SchedulingState = { ...LIVE, exempt: false, can_resume_account: false, can_resume_project: false, can_exempt: false };
const armed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, sessionId: 'synthetic-session', scheduling: REPORTED };
const row = (extra: Partial<UnifiedTrigger> = {}) => ({ id: LOOP, enabled: true, source: { type: 'schedule' }, ...extra }) as UnifiedTrigger;

function draw(options: { live?: WorkspaceSchedulingState; rows?: UnifiedTrigger[]; triggers?: ScheduledTriggerCall[] }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (options.live) client.setQueryData(qk.project.schedulingState(PROJECT), options.live);
  if (options.rows) {
    // Each held row is read by itself; a row not in `rows` reads as removed (null).
    for (const trigger of options.triggers ?? [armed]) {
      client.setQueryData(qk.project.scheduledTrigger(PROJECT, trigger.id), options.rows.find((r) => r.id === trigger.id) ?? null);
    }
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SessionSchedulingPauseCard projectId={PROJECT} triggers={options.triggers ?? [armed]} />
    </QueryClientProvider>,
  );
}

describe('SessionSchedulingPauseCard', () => {
  test('paused, with both rights: the reminder sentence, Resume and "Run just this one"', () => {
    const html = draw({ live: LIVE, rows: [row()] });
    expect(html).toContain('Triggers are paused');
    expect(html).toContain('This reminder is saved');
    expect(html).toContain('Resume all triggers');
    expect(html).toContain('Run just this one');
  });

  test('no rights while the account is paused: no buttons, and it names who can resume', () => {
    const html = draw({ live: { ...LIVE, can_resume_account: false, can_resume_project: false, can_exempt: false }, rows: [row()] });
    expect(html).toContain('An owner or admin can resume them.');
    expect(html).not.toContain('Resume all triggers');
    expect(html).not.toContain('Run just this one');
  });

  test('a webhook row: Resume only, no dead-end "Run just this one"', () => {
    const hook: ScheduledTriggerCall = { kind: 'runtime', id: 'trigger.0123456789ab', scheduling: REPORTED };
    const html = draw({ live: LIVE, rows: [row({ id: hook.id, source: { type: 'webhook' } })], triggers: [hook] });
    expect(html).toContain('This trigger is saved');
    expect(html).toContain('Resume all triggers');
    expect(html).not.toContain('Run just this one');
  });

  test('a row paused by itself or auto-paused: Resume only, no "Run just this one"', () => {
    for (const extra of [{ enabled: false }, { auto_paused: true }]) {
      const html = draw({ live: LIVE, rows: [row(extra)] });
      expect(html).toContain('Resume all triggers');
      expect(html).not.toContain('Run just this one');
    }
  });

  test('a viewer with neither right gets the link to the row on its Triggers page', () => {
    const html = draw({ live: { ...LIVE, can_resume_account: false, can_resume_project: false, can_exempt: false }, rows: [row()] });
    expect(html).toContain('View triggers');
  });

  test('the stored row is exempt: the quiet line only', () => {
    const html = draw({ live: LIVE, rows: [row({ pause_exempt: true })] });
    expect(html).toContain('Runs while triggers are paused');
    expect(html).not.toContain('Resume all triggers');
  });

  test('resumed, live state not loaded, or row removed: nothing', () => {
    expect(draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()] })).toBe('');
    expect(draw({ rows: [row()] })).toBe('');
    expect(draw({ live: LIVE, rows: [] })).toBe('');
  });

  test('no reported state (a daemon older than the card): the live state and the stored row decide', () => {
    const unreported = { ...armed, scheduling: null };
    expect(draw({ live: LIVE, rows: [row()], triggers: [unreported] })).toContain('Resume all triggers');
    expect(draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()], triggers: [unreported] })).toBe('');
  });

  test('a held follow-up a `list` named: both actions are visible buttons inside the Alert\'s action slot', () => {
    const listed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, scheduling: null, listed: true };
    const html = draw({ live: LIVE, rows: [row()], triggers: [listed] });
    expect(html).toContain('role="alert"');
    const actions = html.slice(html.indexOf('data-slot="alert-actions"'));
    expect(actions.length).toBeLessThan(html.length);
    const buttons = [...actions.matchAll(/<button[^>]*data-slot="button"[^>]*>(.*?)<\/button>/g)].map((match) => [match[0], match[1]]);
    expect(buttons.map(([, label]) => label)).toEqual(['Run just this one', 'Resume all triggers']);
    // Never behind a hover, never hidden, never truncated; the row wraps on a narrow column.
    for (const [tag] of buttons) expect(tag).not.toMatch(/hidden|opacity-0|invisible|truncate|group-hover/);
    expect(html).toMatch(/data-slot="alert-actions"[^>]*class="[^"]*flex-wrap/);
    // The secondary action sits native on the warning surface: a warning tint, no white fill.
    const secondary = buttons[1]![0]!;
    expect(secondary).toContain('bg-kortix-orange/15');
    expect(secondary).not.toMatch(/[\s"](?:border-border|bg-background|bg-white)[\s"]/);
  });

  test('two held rows from a list: "Run just these"', () => {
    const a: ScheduledTriggerCall = { kind: 'reminder', id: 'reminder.aaaaaaaaaaaa', scheduling: null, listed: true };
    const b: ScheduledTriggerCall = { kind: 'reminder', id: 'reminder.bbbbbbbbbbbb', scheduling: null, listed: true };
    const html = draw({ live: LIVE, rows: [row({ id: a.id }), row({ id: b.id })], triggers: [a, b] });
    expect(html).toContain('Run just these');
    expect(html).toContain('Resume all triggers');
  });

  test('a list while triggers run: nothing', () => {
    const listed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, scheduling: null, listed: true };
    expect(draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()], triggers: [listed] })).toBe('');
  });
});

