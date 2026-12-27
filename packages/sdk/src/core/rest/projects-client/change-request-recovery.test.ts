import { beforeEach, expect, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import * as recovery from './change-request-recovery';

const calls: { url: string; body: unknown }[] = [];
let originStatus = 200;
let archived = false;
let promptStatus = 200;
let promptCode = 'forbidden';
beforeEach(() => {
  calls.length = 0; originStatus = 200; archived = false; promptStatus = 200; promptCode = 'forbidden';
  configureKortix({ backendUrl: 'https://recovery.test/v1', getToken: async () => 'test', fetch: async (input, init) => {
    const url = String(input); const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    const status = url.endsWith('/prompts') ? promptStatus : init?.method === 'POST' ? 201 : originStatus;
    return new Response(JSON.stringify(status >= 400 ? { error: 'refused', ...(status === 403 ? { code: promptCode } : {}) } : url.endsWith('/origin') ? { session_id: 'origin', branch_name: 'head', runtime_status: archived ? 'archived' : 'stopped' } : { session_id: 'child' }), { status, headers: { 'content-type': 'application/json' } });
  } });
});
const target = { crId: 'change', number: 12, title: 'Synthetic', headRef: 'head', baseRef: 'dev', originSessionId: 'origin' };
const blocker = { kind: 'merge_conflict' as const, conflicts: ['README.md'] };
test('queues recovery on the existing origin without creating a session', async () => {
  expect(await recovery.recoverChangeRequest('project', target, blocker)).toBe('origin');
  expect(calls.map(c => c.url)).toEqual(['https://recovery.test/v1/workspaces/project/sessions/origin', 'https://recovery.test/v1/workspaces/project/sessions/origin/prompts']);
  expect(calls[1].body).toMatchObject({ delivery: 'steer', remint_on_delivery: true });
  expect(JSON.stringify(calls[1].body)).toContain('Do not open a replacement change request');
});
test('creates a linked child for an archived visible origin', async () => {
  archived = true;
  expect(await recovery.recoverChangeRequest('project', target, blocker)).toBe('child');
  expect(calls[1].body).toMatchObject({ parent_session_id: 'origin', base_ref: 'head', metadata: { origin_session_id: 'origin' } });
});
test('an invisible origin becomes a metadata-linked root, never a private parent', async () => {
  originStatus = 404;
  await recovery.recoverChangeRequest('project', target, blocker);
  expect(calls[1].body).toMatchObject({ metadata: { origin_session_id: 'origin' } });
  expect(calls[1].body).not.toHaveProperty('parent_session_id');
});
test('no origin preserves root creation', async () => {
  await recovery.recoverChangeRequest('project', { ...target, originSessionId: null }, blocker);
  expect(calls).toHaveLength(1);
  expect(calls[0].body).not.toHaveProperty('parent_session_id');
});
test('network and server failures never create a duplicate recovery', async () => {
  originStatus = 500;
  await expect(recovery.recoverChangeRequest('project', target, blocker)).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
test('prompt failure does not create a replacement after ambiguous delivery', async () => {
  promptStatus = 500;
  await expect(recovery.recoverChangeRequest('project', target, blocker)).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

test('a definitive prompt permission refusal selects a child, not another root', async () => {
  promptStatus = 403;
  await recovery.recoverChangeRequest('project', target, blocker);
  expect(calls).toHaveLength(3);
  expect(calls[2].body).toMatchObject({ parent_session_id: 'origin' });
});
test('manifest origin recovery updates the same request without applying it', async () => {
  await recovery.recoverChangeRequest('project', target, { kind: 'manifest_invalid', issues: [], manifestFilename: 'kortix.yaml' });
  expect(JSON.stringify(calls[1].body)).toContain('Do not open a replacement change request or apply');
  expect(JSON.stringify(calls[1].body)).toContain('safely check out that source branch');
});

test('SSO and MFA refusal are not converted into new recovery sessions', async () => {
  promptStatus = 403;
  promptCode = 'sso_required';
  await expect(recovery.recoverChangeRequest('project', target, blocker)).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

// A held config change (`held:<session>`) has no git branch: a git recovery can never finish it.
const heldTarget = { ...target, headRef: 'held:origin', baseRef: 'main' };
const promptText = (call: { body: unknown } | undefined) => (call?.body as { parts: { text: string }[] }).parts[0].text;
test('a held config change is remade on the current config by its own session, never merged in git', async () => {
  expect(await recovery.recoverChangeRequest('project', heldTarget, blocker)).toBe('origin');
  const prompt = promptText(calls[1]);
  expect(prompt).not.toMatch(/git diff|source branch|resolved branch|from origin/);
  // The close deletes the held files, so the session saves them first; a push before the close answers 409 held_change_overlap.
  const steps = ['kortix cr show 12', 'kortix cr diff 12', 'kortix config pull', 'kortix validate', 'kortix cr close 12 && kortix config push'].map((step) => prompt.indexOf(step));
  expect(steps).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
  expect(prompt).toContain('A person reviews and merges the replacement');
});
test('a held config change whose session is gone: the new session names no base branch, and pushes before it closes the old request', async () => {
  originStatus = 404;
  expect(await recovery.recoverChangeRequest('project', heldTarget, blocker)).toBe('child');
  const body = calls[1].body as { base_ref?: string; initial_prompt: string };
  expect(body).not.toHaveProperty('base_ref');
  expect(body.initial_prompt.indexOf('kortix config push')).toBeLessThan(body.initial_prompt.indexOf('kortix cr close 12'));
});
test('a held config change that fails validation is remade the same way', async () => {
  await recovery.recoverChangeRequest('project', heldTarget, { kind: 'manifest_invalid', issues: [], manifestFilename: 'kortix.yaml' });
  const prompt = promptText(calls[1]);
  expect(prompt).toContain('fails validation');
  expect(prompt).toContain('kortix config push');
  expect(prompt).not.toContain('source branch');
});
test('a retry with the same attempt id repeats the same request: one prompt, or one session', async () => {
  promptStatus = 500;
  await expect(recovery.recoverChangeRequest('project', heldTarget, blocker, { attemptId })).rejects.toThrow();
  promptStatus = 200;
  await recovery.recoverChangeRequest('project', heldTarget, blocker, { attemptId });
  expect(calls.filter((c) => c.url.endsWith('/prompts')).map((c) => (c.body as { client_message_id: string }).client_message_id)).toEqual([attemptId, attemptId]);
  await recovery.recoverChangeRequest('project', { ...heldTarget, originSessionId: null }, blocker, { attemptId });
  expect(calls.at(-1)?.body).toMatchObject({ session_id: attemptId });
});

// A session create is not repeatable: the id of a create whose answer was lost answers 409.
const lostCreate = (stored: Record<string, unknown>) => {
  configureKortix({ backendUrl: 'https://recovery.test/v1', getToken: async () => 'test', fetch: async (input, init) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === 'POST') return Response.json({ error: 'A session with this id already exists', code: 'session_already_exists' }, { status: 409 });
    return Response.json(stored);
  } });
};
const noOrigin = { ...heldTarget, originSessionId: null };
const attemptId = '11111111-2222-4333-8444-555555555555';
test('Try again after a session was created but its answer was lost returns that session, with no second one and no second prompt', async () => {
  lostCreate({ session_id: attemptId, metadata: { kind: 'change-request-recovery', change_request_id: 'change' } });
  expect(await recovery.recoverChangeRequest('project', noOrigin, blocker, { attemptId })).toBe(attemptId);
  expect(calls.map((c) => c.url)).toEqual([
    'https://recovery.test/v1/workspaces/project/sessions',
    `https://recovery.test/v1/workspaces/project/sessions/${attemptId}`,
  ]);
});
test('an existing session of another change is never taken for this recovery', async () => {
  lostCreate({ session_id: attemptId, metadata: { kind: 'change-request-recovery', change_request_id: 'another-change' } });
  await expect(recovery.recoverChangeRequest('project', noOrigin, blocker, { attemptId })).rejects.toMatchObject({ code: 'session_already_exists' });
});
