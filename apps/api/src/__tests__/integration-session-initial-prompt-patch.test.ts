/**
 * Integration test (real Postgres, the real HTTP route): `metadata.initial_prompt`
 * on PATCH /sessions/:id. The server turns that key into the session's first
 * user turn when its first box boots (session-open-provision.ts,
 * `prepareInitialSandboxTurn`), so writing it is prompting the session.
 *
 * - A person who sees the session but may not prompt it (no
 *   `project.session.start`): 403, nothing written. The route's floor
 *   refuses it; the route also asks `mayPromptSessions`, the prompt routes'
 *   own rule, before it writes the key.
 * - A member who may prompt it: 403 `session_owner_only`, nothing written.
 *   The first box runs the key under the credential of whoever opens it, not
 *   of its writer, so only the creator writes it; a member prompts the
 *   session once it runs.
 * - The creator: 200, no mark.
 * - A session that has started (its runtime exists): 409 `session_started`,
 *   nothing written. Its first turn ran already; the key would only rewrite
 *   what the transcript shows as that turn (sent-prompts.ts).
 * - `inbound` (who may message the session) is a person's decision: the
 *   session's own credential gets 403 `person_only`, as on `PUT …/inbound`.
 */
import { describe, expect, test } from 'bun:test';

const { projectSessions } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { bindRole, customRole, installFollowSuite, person, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('session-initial-prompt-patch');

/** Sees the project's sessions; may not start a turn in one. */
const VIEWER_ACTIONS = ['project.read', 'project.session.list', 'project.session.read'];

type World = Awaited<ReturnType<typeof world>>;

async function patch(w: World, sessionId: string, key: string, body: unknown) {
  const res = await app.request(`/v1/projects/${w.projectId}/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

async function row(sessionId: string) {
  const [r] = await db
    .select({ metadata: projectSessions.metadata, reachedByOthersAt: projectSessions.reachedByOthersAt })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId));
  return { initialPrompt: ((r?.metadata ?? {}) as Record<string, unknown>).initial_prompt, marked: r?.reachedByOthersAt instanceof Date };
}

/** A project-wide session of the creator that has not started: no runtime yet. */
async function setup(label: string) {
  // Not a sole workspace: account membership alone reaches no project (C3), so each person's project role decides.
  const w = await world(label);
  const creator = await person(w, 'creator', { projectRole: 'manager' });
  const member = await person(w, 'member', { projectRole: 'member' });
  const viewer = await person(w, 'viewer');
  await bindRole(w, { type: 'user', id: viewer.userId }, await customRole(w, 'viewer', VIEWER_ACTIONS));
  const { sessionId } = await startSession(w, creator);
  await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, sessionId));
  return { w, creator, member, viewer, sessionId };
}

describe("metadata.initial_prompt needs the right to prompt the session", () => {
  test('a person who sees the session and may not prompt it: 403, nothing written', async () => {
    const { w, viewer, sessionId } = await setup('initial-prompt-viewer');
    const res = await patch(w, sessionId, viewer.key, { metadata: { initial_prompt: 'from a viewer' } });
    // The route's own floor (`project.session.start`) refuses before the session loads.
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_project_membership', action: 'project.session.start' });
    expect(await row(sessionId)).toEqual({ initialPrompt: undefined, marked: false });
  });

  test("a member who may prompt it: 403 session_owner_only, nothing written: the first box would run it as its opener", async () => {
    const { w, member, sessionId } = await setup('initial-prompt-member');
    const res = await patch(w, sessionId, member.key, { metadata: { initial_prompt: 'from a member' } });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ code: 'session_owner_only' });
    expect(await row(sessionId)).toEqual({ initialPrompt: undefined, marked: false });
  });

  test('the creator: 200, no mark', async () => {
    const { w, creator, sessionId } = await setup('initial-prompt-creator');
    expect((await patch(w, sessionId, creator.key, { metadata: { initial_prompt: 'from the creator' } })).status).toBe(200);
    expect(await row(sessionId)).toEqual({ initialPrompt: 'from the creator', marked: false });
  });

  test('a session that has started: 409 session_started, nothing written, for the creator too', async () => {
    const { w, creator, member, sessionId } = await setup('initial-prompt-started');
    await db.update(projectSessions).set({ runtimeSessionId: 'ses_started' }).where(eq(projectSessions.sessionId, sessionId));
    const started = await patch(w, sessionId, creator.key, { metadata: { initial_prompt: 'too late' } });
    expect(started.status, JSON.stringify(started.body)).toBe(409);
    expect(started.body).toMatchObject({ code: 'session_started' });
    expect((await patch(w, sessionId, member.key, { metadata: { initial_prompt: 'too late' } })).status).toBe(403);
    expect(await row(sessionId)).toEqual({ initialPrompt: undefined, marked: false });
  });
});

describe('metadata.inbound is the session person\'s decision', () => {
  test("the session's own credential: 403 person_only, nothing written; the creator: 200", async () => {
    const { w, creator, sessionId } = await setup('inbound-person-only');
    // A session credential lives while its session has an active box.
    const { sessionSandboxes } = await import('@kortix/db');
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: `sbx-inbound-${sessionId.slice(0, 8)}`, status: 'active' });
    const own = await createAccountToken({ accountId: w.accountId, userId: creator.userId, projectId: w.projectId, sessionId, name: `Session ${sessionId.slice(0, 8)}`, agentGrant: null, onBehalfOfUserId: creator.userId });
    const refused = await patch(w, sessionId, own.secretKey, { metadata: { inbound: 'accept' } });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body).toMatchObject({ code: 'person_only' });
    expect(await inboundOf(sessionId)).toBeUndefined();
    const allowed = await patch(w, sessionId, creator.key, { metadata: { inbound: 'hold' } });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(await inboundOf(sessionId)).toBe('hold');
  });
});

async function inboundOf(sessionId: string) {
  const [r] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return ((r?.metadata ?? {}) as Record<string, unknown>).inbound;
}
