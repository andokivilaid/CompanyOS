import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { projectSessions, reviewItems, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAutomergeWorld, FAKE_GITHUB_TOKEN, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
let owner: string, manager: string, path: string, sessionId: string, ref: string;
beforeAll(async () => {
  world = await createAutomergeWorld('work-review-authority');
  await world.setFlag(true, 'review_outcome');
  // Agents a person can pick: only a primary agent is offered as a reviewer.
  await world.pushBranch('main', { 'kortix.yaml': MANIFEST.replaceAll('    kortix_permissions', '    primary: true\n    kortix_permissions') });
  const session = await world.session('builder', world.OWNER);
  sessionId = session.sessionId;
  owner = await world.personToken(world.OWNER);
  manager = await world.personToken(world.MANAGER);
  path = `/v1/projects/${world.project.project_id}/review/items`;
  ref = await world.pushBranch(session.branch, {
    'notes.txt': 'A draft.',
    'cover.png': 'image',
    'agents/helper.md': 'Instructions.',
    'app.ts': 'export const status = true;',
    'private.txt': FAKE_GITHUB_TOKEN,
  });
});
// One review per piece of work: the next test submits the same files as new work.
afterEach(async () => {
  await db.update(reviewItems).set({ status: 'rejected' }).where(eq(reviewItems.originSessionId, sessionId));
});
afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  await world.remove();
});

async function submit(file: string, risk = 'none') {
  const response = await world.post(path, owner, {
    kind: 'output',
    title: 'Review the draft',
    session_id: sessionId,
    risk,
    work: { key: crypto.randomUUID(), next: 'Update the draft', files: [{ path: file, ref }] },
  });
  const item = (await response.json()) as { review_item_id: string; risk: string };
  expect(response.status, JSON.stringify(item)).toBe(201);
  return item;
}

test('a manager can read the review without being able to prompt its private session', async () => {
  const item = await submit('notes.txt');
  const url = path + '/' + item.review_item_id;
  const act = (verdict: string) =>
    world.post(url + '/act', manager, { key: crypto.randomUUID(), revision: 1, verdict, feedback: 'Review this.' });
  const takeover = await act('takeover');
  expect(takeover.status).toBe(403);
  const detail = await world.get(url, manager);
  expect(detail).toMatchObject({ review_item: { metadata: { work: { can_takeover: false } } } });
  // A prior assignment does not grant permission after the session becomes private.
  await db
    .update(reviewItems)
    .set({ metadata: sql`jsonb_set(${reviewItems.metadata}, '{work,reviewer_id}', to_jsonb(${world.MANAGER}::text))` })
    .where(eq(reviewItems.reviewItemId, item.review_item_id));
  for (const action of ['ask', 'comment', 'approve', 'changes']) expect((await act(action)).status).toBe(403);
  expect((await act('reject')).status).toBe(200);
  expect(
    await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId)),
  ).toHaveLength(0);
});

test('the server classifies pinned evidence independently of a reported low risk', async () => {
  expect((await submit('app.ts', 'low')).risk).toBe('high');
  expect((await submit('agents/helper.md')).risk).toBe('high');
  expect((await submit('private.txt')).risk).toBe('high');
  expect((await submit('notes.txt')).risk).toBe('low');
  // A picture needs a person, and is not a risk.
  expect((await submit('cover.png')).risk).toBe('none');
});

test('an authorized reviewer can still ask a question and approve the same revision', async () => {
  const item = await submit('notes.txt');
  for (const verdict of ['ask', 'approve']) {
    const response = await world.post(path + '/' + item.review_item_id + '/act', owner, {
      key: crypto.randomUUID(),
      revision: 1,
      verdict,
      feedback: 'Review this draft.',
    });
    expect(response.status).toBe(200);
  }
  const queued = await db
    .select()
    .from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.sessionId, sessionId));
  expect(queued).toHaveLength(2);
  expect(queued.every((row) => row.actorUserId === world.OWNER)).toBe(true);
});

test('the reviewer menu lists only agents the hand-over accepts, never the author', async () => {
  const item = await submit('notes.txt');
  const url = path + '/' + item.review_item_id;
  const { review_item } = (await world.get(url + '?reviewer_ids=', owner)) as {
    review_item: { agent: string; metadata: { work: { eligible_reviewer_ids: string[]; eligible_reviewer_agents: { id: string }[] } } };
  };
  const agents = review_item.metadata.work.eligible_reviewer_agents.map((agent) => agent.id);
  expect(review_item.metadata.work.eligible_reviewer_ids).toEqual([]);
  expect(review_item.agent).toBe('builder');
  expect(agents).toEqual(['reviewer']);
  const give = (reviewer_agent: string) => world.post(url + '/act', owner, { key: 'to-' + reviewer_agent, revision: 1, verdict: 'assign_agent', reviewer_agent });
  for (const refused of ['builder', 'not-an-agent']) expect((await give(refused)).status).toBe(403);
  expect((await give(agents[0]!)).status).toBe(200);
});

test('handoff checks prompt access again and transfers decision rights exactly once', async () => {
  const item = await submit('notes.txt');
  const url = path + '/' + item.review_item_id;
  const lookup = () => world.get(url + '?reviewer_ids=' + world.MANAGER, owner);
  const handoff = () =>
    world.post(url + '/act', owner, { key: 'transfer', revision: 1, verdict: 'reassign', reviewer_id: world.MANAGER });
  const share = (visibility: 'private' | 'project') =>
    db.update(projectSessions).set({ visibility }).where(eq(projectSessions.sessionId, sessionId));
  try {
    await share('project');
    expect(await lookup()).toMatchObject({
      review_item: { metadata: { work: { eligible_reviewer_ids: [world.MANAGER] } } },
    });
    await share('private');
    expect((await handoff()).status).toBe(403);
    await share('project');
    expect((await handoff()).status).toBe(200);
    expect((await handoff()).status).toBe(200);
    const detail = await world.get(url, manager);
    expect(detail).toMatchObject({
      review_item: {
        metadata: {
          work: {
            can_act: true,
            reviewer_id: world.MANAGER,
            events: [
              { kind: 'submitted' },
              {
                kind: 'reassign',
                actor_id: world.OWNER,
                previous_reviewer_id: world.OWNER,
                reviewer_id: world.MANAGER,
              },
            ],
          },
        },
      },
    });
    const reject = (token: string) => world.post(url + '/act', token, { key: 'deny', revision: 1, verdict: 'reject' });
    expect((await reject(owner)).status).toBe(403);
    expect((await reject(manager)).status).toBe(200);
  } finally {
    await share('private');
  }
});

test('with review_outcome off, a new output answers 403 feature_disabled and an output submitted before can still be decided', async () => {
  const item = await submit('notes.txt');
  await world.setFlag(false, 'review_outcome');
  try {
    const submitted = await world.post(path, owner, {
      kind: 'output',
      title: 'Review the draft',
      session_id: sessionId,
      work: { key: crypto.randomUUID(), next: 'Update the draft', files: [{ path: 'notes.txt', ref }] },
    });
    expect(submitted.status).toBe(403);
    expect(await submitted.json()).toMatchObject({ code: 'feature_disabled', feature: 'review_outcome' });
    const acted = await world.post(path + '/' + item.review_item_id + '/act', owner, {
      key: crypto.randomUUID(),
      revision: 1,
      verdict: 'approve',
    });
    expect(acted.status).toBe(200);
    expect(await acted.json()).toMatchObject({ status: 'approved' });
  } finally {
    await world.setFlag(true, 'review_outcome');
  }
});

test('a question carries the files it is about to Review, keeps only the ones it can show, and none with review_outcome off', async () => {
  const ask = async (requestId: string) => {
    const response = await world.post(`/v1/projects/${world.project.project_id}/turn-question`, owner, {
      session_id: sessionId,
      request_id: requestId,
      parkable: true,
      questions: [{
        question: 'Which cover?',
        header: 'Cover',
        options: [{ label: 'This one', description: '' }],
        files: [{ path: 'cover.png', ref }, { artifact_id: sessionId }, { path: '../secret', ref }, { path: 'cover.png', ref: 'main' }],
      }],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { asks } = (await world.get(`/v1/projects/${world.project.project_id}/asks`, owner)) as {
      asks: { request_id: string; question?: { questions: { files?: unknown }[] } }[];
    };
    return asks.find((row) => row.request_id === requestId)?.question?.questions[0];
  };
  expect((await ask('question-files-on'))?.files).toEqual([{ path: 'cover.png', ref }, { artifact_id: sessionId }]);
  await world.setFlag(false, 'review_outcome');
  try {
    const plain = await ask('question-files-off');
    expect(plain).toMatchObject({ question: 'Which cover?' });
    expect(plain).not.toHaveProperty('files');
  } finally {
    await world.setFlag(true, 'review_outcome');
  }
});
