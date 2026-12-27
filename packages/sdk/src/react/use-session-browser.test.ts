import { expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '../core/http/config';

// Same harness as `./use-chrome-connections.test.ts`: react-query is reduced to
// identity functions so a hook returns its config.
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({ invalidateQueries: () => {} }),
}));

const { useSessionBrowser, useTakeOverSessionBrowser } = await import('./use-session-browser');

type RefetchInterval = (query: { state: { data: unknown } }) => number;
const interval = (data: unknown) => ((useSessionBrowser('p1', 's1') as unknown as { refetchInterval: RefetchInterval }).refetchInterval)({ state: { data } });

test('useSessionBrowser polls every second while the browser starts, so the panel counts down and shows it as soon as it runs', () => {
  const browser = { kind: 'session', account: null, headful: false, country: 'US', proxy: 'none', takeover: null };
  expect(interval({ enabled: true, browser: { ...browser, state: 'starting', starting: { since: '2026-12-05T20:00:00.000Z', typical_seconds: 5 } } })).toBe(1_000);
  expect(interval({ enabled: true, browser: { ...browser, state: 'running', starting: null } })).toBe(5_000);
  expect(interval({ enabled: true, browser: null })).toBe(5_000);
  expect(interval(undefined)).toBe(5_000);
});

test('useTakeOverSessionBrowser sends the handoff it is asked for', async () => {
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  const fetched = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({ handoff_id: 'hnd_1' })) as unknown as typeof fetch);
  const { mutationFn } = useTakeOverSessionBrowser('p1', 's1') as unknown as { mutationFn: (handoffId?: string) => Promise<unknown> };
  await mutationFn('hnd_1');
  expect(fetched.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ handoff_id: 'hnd_1' }));
  fetched.mockRestore();
});
