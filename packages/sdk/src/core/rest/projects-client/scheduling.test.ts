import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { getSchedulingState, resumeScheduling, setTriggerPauseExempt, type WorkspaceSchedulingState } from './scheduling';

let calls: { url: string; method: string; body: unknown }[] = [];
let bodies: Record<string, unknown> = {};

const STATE: WorkspaceSchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  can_resume_account: true,
  can_resume_project: true,
  can_exempt: true,
};

beforeEach(() => {
  calls = [];
  bodies = {};
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    const method = opts.method ?? 'GET';
    calls.push({ url: String(url), method, body: opts.body ? JSON.parse(opts.body) : undefined });
    const body = bodies[`${method} ${String(url)}`] ?? {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

test('getSchedulingState GETs the workspace scheduling state', async () => {
  bodies['GET http://test.local/workspaces/p1/triggers/scheduling-state'] = STATE;
  expect(await getSchedulingState('p1')).toEqual(STATE);
  expect(calls).toEqual([{ url: 'http://test.local/workspaces/p1/triggers/scheduling-state', method: 'GET', body: undefined }]);
});

test('resumeScheduling turns off each switch it is asked to, then reads the state back', async () => {
  const resumed = { ...STATE, paused: false, account_paused: false };
  bodies['GET http://test.local/workspaces/p1/triggers/scheduling-state'] = resumed;
  expect(await resumeScheduling('p1', { account: true, project: true })).toEqual(resumed);
  expect(calls.map((c) => `${c.method} ${c.url} ${JSON.stringify(c.body ?? null)}`)).toEqual([
    'PATCH http://test.local/workspaces/p1/automations {"paused":false}',
    'PATCH http://test.local/workspaces/p1/triggers/activation {"paused":false}',
    'GET http://test.local/workspaces/p1/triggers/scheduling-state null',
  ]);
});

test('resumeScheduling leaves a switch it is not asked to resume alone', async () => {
  await resumeScheduling('p1', { account: false, project: true });
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    'PATCH http://test.local/workspaces/p1/triggers/activation',
    'GET http://test.local/workspaces/p1/triggers/scheduling-state',
  ]);
});

test('setTriggerPauseExempt PATCHes a loop through its session, any other row through the runtime route', async () => {
  bodies['PATCH http://test.local/workspaces/p1/sessions/s1/reminders/reminder.0123456789ab'] = {
    id: 'reminder.0123456789ab',
    pause_exempt: true,
    scheduling: { ...STATE, paused: false, exempt: true },
  };
  const loop = await setTriggerPauseExempt('p1', { kind: 'reminder', id: 'reminder.0123456789ab', sessionId: 's1' }, true);
  expect(loop.scheduling.exempt).toBe(true);
  await setTriggerPauseExempt('p1', { kind: 'runtime', id: 'trigger.0123456789ab' }, false);
  // A loop whose session is unknown still has a runtime row.
  await setTriggerPauseExempt('p1', { kind: 'reminder', id: 'reminder.0123456789ab' }, true);
  expect(calls.map((c) => `${c.method} ${c.url} ${JSON.stringify(c.body)}`)).toEqual([
    'PATCH http://test.local/workspaces/p1/sessions/s1/reminders/reminder.0123456789ab {"pause_exempt":true}',
    'PATCH http://test.local/workspaces/p1/triggers/runtime/trigger.0123456789ab {"pause_exempt":false}',
    'PATCH http://test.local/workspaces/p1/triggers/runtime/reminder.0123456789ab {"pause_exempt":true}',
  ]);
});
