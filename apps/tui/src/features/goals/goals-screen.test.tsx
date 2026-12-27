/**
 * The real screen, view and SDK over HTTP: creation follows the host setting,
 * and an existing goal keeps its controls either way.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { ProjectGoalRecord } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';

import { testRender } from '@opentui/react/test-utils';

import { initKortix, resetKortixForTest } from '../../kortix.ts';
import { Screen } from '../../screens.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIZE = { width: 100, height: 24 };
const GOAL: ProjectGoalRecord = {
  goal_id: 'goal-1',
  project_id: 'p1',
  revision: 1,
  title: 'Close the books',
  state: 'active',
  waiting_on: null,
  chase_at: null,
  summary: 'Reconciling.',
  paused_at: null,
  paused_by_user_id: null,
  stopped_at: null,
  blocked_reason: null,
  assigned_user_id: null,
  created_by_user_id: 'u1',
  agent: 'finance',
  space: null,
  drive_id: 'd1',
  folder: '/Users/u1/Goals/close',
  box_folder: '/drives/me/Goals/close',
  slug: 'close',
  owner_session_id: 's1',
  sessions: [],
  criteria_revision: 1,
  criteria: [],
  verification: null,
  heartbeat_every: '4h',
  next_wake_at: null,
  last_wake_at: null,
  max_wakes_per_day: 12,
  wakes_today: 0,
  max_sessions: 10,
  provenance: 'api',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  capabilities: { read: true, edit: true, pause: true, resume: false, stop: true, restart: false, answer: true, edit_criteria: false },
};

let goals: ProjectGoalRecord[] = [];
const writes: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method !== 'GET') {
      writes.push(`${request.method} ${pathname}`);
      return Response.json(GOAL);
    }
    if (pathname.endsWith('/goals')) return Response.json({ goals });
    if (pathname.endsWith('/p1')) return Response.json({ project_id: 'p1', experimental: { goals: true } });
    return Response.json({}, { status: 404 });
  },
});

beforeAll(() => {
  resetKortixForTest();
  initKortix({ name: 'test', backendUrl: `${server.url.origin}/v1`, token: 't', accountId: '', userEmail: '', source: 'env' });
});
afterEach(() => {
  writes.length = 0;
});
afterAll(() => {
  resetKortixForTest();
  void server.stop(true);
});

async function mount(rows: ProjectGoalRecord[], first: string) {
  goals = rows;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await testRender(
    <QueryClientProvider client={client}>
      <Screen
        route="goals"
        projectId="p1"
        accountId={null}
        sessionId={null}
        focused
        width={SIZE.width}
        height={SIZE.height}
        webBaseUrl="http://127.0.0.1:9"
        onBack={() => {}}
        onOpenSession={() => {}}
        onToast={() => {}}
      />
    </QueryClientProvider>,
    SIZE,
  );
  const frame = async (text: string) => {
    for (let i = 0; i < 200 && !screen.captureCharFrame().includes(text); i++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
      await screen.flush();
    }
    return screen.captureCharFrame();
  };
  const press = async (key: string) => {
    await act(async () => screen.mockInput.pressKey(key));
    await screen.flush();
    return screen.captureCharFrame();
  };
  await frame(first);
  return {
    ...screen,
    frame,
    press,
    destroy: () => {
      act(() => screen.renderer.destroy());
      client.clear();
    },
  };
}

describe('/goals with standalone Goals hidden (the default)', () => {
  test('an empty list offers no creation and n does nothing', async () => {
    const screen = await mount([], 'No goals yet');
    expect(screen.captureCharFrame()).toContain('No goals yet');
    expect(screen.captureCharFrame()).not.toMatch(/start a goal|new goal/);
    expect(await screen.press('n')).not.toContain('Outcome ›');
    expect(writes).toEqual([]);
    screen.destroy();
  });

  test('an existing goal still opens and pauses', async () => {
    const screen = await mount([GOAL], 'Close the books');
    expect(await screen.press('n')).not.toContain('Outcome ›');
    await act(async () => screen.mockInput.pressEnter());
    expect(await screen.frame('p pause')).toContain('p pause');
    await screen.press('p');
    for (let i = 0; i < 200 && writes.length === 0; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    expect(writes).toEqual(['POST /v1/workspaces/p1/goals/goal-1/pause']);
    screen.destroy();
  });
});
