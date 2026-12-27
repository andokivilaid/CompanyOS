import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { reportPromptTiming } from './prompt-timings';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: { ok: true } };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: { ok: true } };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), { status: nextResponse.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

test("reportPromptTiming POSTs a prompt's browser steps to the session's prompt-timings route", async () => {
  await reportPromptTiming('P1', 's 1', { message_id: 'msg_1', client_send_ms: 12, client_post_ms: 140, client_visible_ms: 2_300 });
  expect(last().url).toBe('http://test.local/workspaces/P1/sessions/s%201/prompt-timings');
  expect(last().method).toBe('POST');
  expect(last().body).toEqual({ message_id: 'msg_1', client_send_ms: 12, client_post_ms: 140, client_visible_ms: 2_300 });
});

test('reportPromptTiming names the first prompt of a session with first: true', async () => {
  await reportPromptTiming('P1', 's1', { first: true, client_visible_ms: 900 });
  expect(last().body).toEqual({ first: true, client_visible_ms: 900 });
});

test('reportPromptTiming throws on a refusal', async () => {
  nextResponse = { status: 404, body: { error: 'No record of this prompt by you' } };
  await expect(reportPromptTiming('P1', 's1', { message_id: 'msg_x', client_visible_ms: 1 })).rejects.toThrow();
});
