import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

import { configureKortix } from '../core/http/config';
import { stopSessions } from './stop-sessions';

const realFetch = globalThis.fetch;
let calls: string[] = [];
let refuse: (url: string) => boolean = () => false;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  calls = [];
  refuse = () => false;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (refuse(url)) return json({ error: 'no' }, 500);
    const start = /\/sessions\/([^/]+)\/start/.exec(url);
    if (start) return json({ stage: 'ready', runtime_session_id: `rt-${start[1]}`, sandbox: { external_id: `sb-${start[1]}`, provider: 'platinum', status: 'active' }, session_id: start[1] });
    return json({ prompts: [], ok: true });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const index = (part: string) => calls.findIndex((url) => url.includes(part));

test('each session holds its inbox, then its own box aborts its own turn', async () => {
  await stopSessions('p1', ['stop-a', 'stop-b']);
  for (const id of ['stop-a', 'stop-b']) {
    const hold = index(`/sessions/${id}/prompts/hold`);
    const abort = index(`/p/sb-${id}/8000/kortix/runtime/sessions/rt-${id}/abort`);
    expect(hold).toBeGreaterThanOrEqual(0);
    expect(abort).toBeGreaterThan(hold);
  }
});

test('a failed hold does not cost the Stop', async () => {
  refuse = (url) => url.includes('/prompts/hold');
  await stopSessions('p1', ['stop-c']);
  expect(index('/abort')).toBeGreaterThanOrEqual(0);
});

test('one refusal still stops the others, and is thrown', async () => {
  refuse = (url) => url.includes('rt-stop-d/abort');
  await expect(stopSessions('p1', ['stop-d', 'stop-e'])).rejects.toThrow('Stopping the session failed');
  expect(index('rt-stop-e/abort')).toBeGreaterThanOrEqual(0);
});
