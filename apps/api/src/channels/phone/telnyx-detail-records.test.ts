import { afterEach, expect, jest, mock, test } from 'bun:test';

mock.module('../../config', () => ({ config: {
  TELNYX_API_KEY: 'synthetic-key',
  TELNYX_API_URL: 'https://carrier.example.test/v2',
  TELNYX_MESSAGING_PROFILE_ID: 'synthetic-profile',
  TELNYX_CALL_CONTROL_APP_ID: 'synthetic-app',
} }));
const { listTelnyxDetailRecords } = await import('./telnyx-api');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; jest.useRealTimers(); });

async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    for (let turn = 0; turn < 30; turn++) await Promise.resolve();
    jest.advanceTimersByTime(1000);
  }
}

test('detail records retry a timed-out page without duplicating earlier pages', async () => {
  jest.useFakeTimers();
  const pages: string[] = [];
  globalThis.fetch = Object.assign(mock(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const page = `${url.searchParams.get('filter[date_range]')}:${url.searchParams.get('page[number]')}`;
    pages.push(page);
    if (pages.length === 2) {
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    const body = JSON.stringify({ data: [{ id: page, cost: '0.01' }], meta: { total_pages: 2 } });
    return Object.assign(new Response(body), { text: async () => body });
  }), { preconnect: originalFetch.preconnect });
  const pending = listTelnyxDetailRecords('messaging');
  await advance(20_000);
  expect((await pending).map((r) => r.id)).toEqual(['yesterday:1', 'yesterday:2', 'today:1', 'today:2']);
  expect(pages).toEqual(['yesterday:1', 'yesterday:2', 'yesterday:2', 'today:1', 'today:2']);
}, 30_000);

test('detail record retries stop after three transient failures', async () => {
  jest.useFakeTimers();
  const fetcher = mock(async () => Object.assign(new Response('unavailable', { status: 503 }), { text: async () => 'unavailable' }));
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  const result = listTelnyxDetailRecords('messaging').catch((error: unknown) => error);
  await advance(5_000);
  expect(await result).toMatchObject({ status: 503, path: '/detail_records' });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('detail records do not retry an authentication refusal', async () => {
  const fetcher = mock(async () => new Response('unauthorized', { status: 401 }));
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  await expect(listTelnyxDetailRecords('messaging')).rejects.toMatchObject({ status: 401 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
