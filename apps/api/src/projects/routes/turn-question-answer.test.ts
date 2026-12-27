import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as access from '../lib/access';
import * as pending from '../lib/pending-questions';

const projectId = '33333333-3333-4333-8333-333333333333';
const sessionId = '55555555-5555-4555-8555-555555555555';
let release: 'released' | 'already_answered' | 'unreachable' = 'released';
let claimed = false;
let replies: string[][][] = [];
let queued: string[] = [];

mock.module('../lib/access', () => ({
  ...access,
  loadProjectForUser: async () => ({ row: { accountId: projectId }, userId: projectId }),
  loadVisibleSession: async () => ({ row: {} }),
}));
mock.module('../lib/pending-questions', () => ({
  ...pending,
  getOpenQuestion: async () => claimed ? null : ({
    request_id: 'que_synthetic', questions: [{ question: 'What should this agent do?', header: 'Role', options: [] }],
  }),
  resolvePendingQuestion: async () => {
    if (claimed) return false;
    claimed = true;
    return true;
  },
}));
mock.module('../session-lifecycle/release-runtime-question', () => ({
  releaseRuntimeQuestion: async (_session: string, _request: string, answers: string[][]) => {
    replies.push(answers);
    return release;
  },
}));
// The answer runs the session's agent, so the route asks the agent gate first
// (`http-session-agent-gate.ts`). It reads Postgres, which this suite does not
// have: stubbed, and recorded so a test can refuse it.
let agentRefused = false;
let agentChecks: string[] = [];
mock.module('../lib/http-session-agent-gate', () => ({
  assertMayRunSessionAgent: async (_c: unknown, _loaded: unknown, _project: string, target: string) => {
    agentChecks.push(target);
    if (agentRefused) throw new HTTPException(403, { message: 'agent_not_accessible' });
  },
  mayRunSessionAgent: async () => !agentRefused,
}));
const realSessionLifecycle = await import('../session-lifecycle');
mock.module('../session-lifecycle', () => ({
  ...realSessionLifecycle,
  deliverThroughQueue: async (input: { text: string }) => {
    queued.push(input.text);
    return 'queued';
  },
}));

const { projectsApp } = await import('../lib/app');
(await import('./turn-questions')).registerTurnQuestionsRoutes();
const app = new Hono();
app.route('/v1/projects', projectsApp);
function answer() {
  return app.request(`/v1/projects/${projectId}/sessions/${sessionId}/question`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ answers: [['Summarize synthetic reports']] }),
  });
}
beforeEach(() => { release = 'released'; claimed = false; replies = []; queued = []; agentRefused = false; agentChecks = []; });

test('the answer asks the agent gate for the session first', async () => {
  expect((await answer()).status).toBe(200);
  expect(agentChecks).toEqual([sessionId]);
});

test('a caller who may not run the session agent gets 403 and the question stays open', async () => {
  // Strix CWE-863 on #13923: the answer would wake or provision a box for that agent.
  agentRefused = true;
  expect((await answer()).status).toBe(403);
  expect(claimed).toBe(false);
  expect(replies).toEqual([]);
  expect(queued).toEqual([]);
});

test('answers a live blocking question without queueing a second turn', async () => {
  const response = await answer();
  expect(response.status).toBe(200);
  expect(replies).toEqual([[['Summarize synthetic reports']]]);
  expect(queued).toEqual([]);
  expect(await response.json()).toEqual({ ok: true, delivery: 'delivered' });
});

for (const outcome of ['already_answered', 'unreachable'] as const) {
  test(`a cold or unavailable runtime (${outcome}) keeps the durable follow-up`, async () => {
    release = outcome;
    const response = await answer();
    expect(response.status).toBe(200);
    expect(replies).toHaveLength(1);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toContain('Summarize synthetic reports');
    expect(await response.json()).toEqual({ ok: true, delivery: 'queued' });
  });
}

test('concurrent submissions release only the claimed answer', async () => {
  const responses = await Promise.all([answer(), answer()]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(replies).toHaveLength(1);
  expect(queued).toEqual([]);
});

test('a second submission cannot release or enqueue the answer twice', async () => {
  await answer();
  expect((await answer()).status).toBe(409);
  expect(replies).toHaveLength(1);
  expect(queued).toEqual([]);
});
