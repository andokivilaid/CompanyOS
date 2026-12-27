/**
 * The mobile analytics client with the REAL posthog-react-native SDK, sending
 * to a local capture sink: what leaves the phone, byte for byte. Only React
 * Native itself is faked (bun has no native runtime).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

mock.module('react-native', () => ({
  Platform: { OS: 'ios', Version: '18.0', constants: { systemName: 'iOS' }, select: (o: Record<string, unknown>) => o.ios ?? o.default },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  NativeModules: {},
  Dimensions: { get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }) },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove() {} }) },
}));

const { createAnalytics } = await import('./analytics');

interface SentEvent {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
}

const bodies: string[] = [];
const configReads: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      // The SDK reads the project config at start (GET /array/<key>/config): no person data.
      if (request.method !== 'POST') {
        const url = new URL(request.url);
        configReads.push(`${url.pathname}${url.search}`);
        return Response.json({});
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      const gzip = request.headers.get('content-encoding') === 'gzip' || new URL(request.url).searchParams.get('compression') === 'gzip-js';
      bodies.push(new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes));
      return Response.json({ status: 1 });
    },
  });
});

afterAll(() => server.stop(true));

function sentEvents(): SentEvent[] {
  return bodies.flatMap((body) => {
    const parsed = JSON.parse(body) as { batch?: SentEvent[] } | SentEvent[];
    return Array.isArray(parsed) ? parsed : (parsed.batch ?? []);
  });
}

const NOW = Date.parse('2026-11-30T12:00:00Z');
// A Supabase user as useAuth passes it: everything but the id, the date and the provider must stay on the phone.
const supabaseUser = (id: string, createdAt: string, provider: string) => ({
  id,
  created_at: createdAt,
  email: `${id}-secret-mail@example.com`,
  phone: '+15550001111',
  app_metadata: { provider },
  user_metadata: { full_name: `Secret Name ${id}` },
});

function newAnalytics() {
  bodies.length = 0;
  return createAnalytics(
    { key: 'phc_test', host: `http://127.0.0.1:${server.port}`, environment: 'local' },
    { platform: 'ios', appVersion: '1.6.65', now: () => NOW },
  );
}

async function flush(analytics: ReturnType<typeof newAnalytics>): Promise<SentEvent[]> {
  await analytics.client()?.flush();
  return sentEvents();
}

describe('mobile analytics through the real SDK', () => {
  test('a new person: queued screens, then sign-in identifies and reports auth_completed once', async () => {
    const analytics = newAnalytics();
    // Before the first auth answer: queued.
    analytics.track('app_opened', { launch: 'cold' });
    analytics.screen(['auth']);
    analytics.setUser(null);
    analytics.authStarted('apple');
    const user = supabaseUser('user-new-1', new Date(NOW - 30_000).toISOString(), 'apple');
    analytics.setUser(user, true);
    // Supabase emits SIGNED_IN again on a refresh: no second auth_completed.
    analytics.setUser(user, true);
    analytics.screen(['projects', '[id]', 'sessions']);

    const events = await flush(analytics);
    expect(events.map((e) => e.event)).toEqual(['app_opened', '$screen', '$identify', 'auth_completed', '$screen']);

    const [opened, authScreen, identify, completed, projectScreen] = events;
    expect(opened.properties.launch).toBe('cold');
    expect(authScreen.properties.$screen_name).toBe('/auth');
    expect(projectScreen.properties.$screen_name).toBe('/projects/:id/sessions');
    expect(completed.properties).toMatchObject({ kind: 'signup', method: 'apple' });

    // The anonymous screens merge into the person; later events carry the user id.
    expect(identify.distinct_id).toBe('user-new-1');
    expect(identify.properties.$anon_distinct_id).toBe(opened.distinct_id);
    expect(opened.distinct_id).not.toBe('user-new-1');
    expect(completed.distinct_id).toBe('user-new-1');
    expect(projectScreen.distinct_id).toBe('user-new-1');

    for (const event of events) {
      expect(event.properties).toMatchObject({ environment: 'local', platform: 'ios', app_version: '1.6.65' });
    }
    // The one other request: the project config, with no person id in it.
    expect([...new Set(configReads)]).toEqual(['/array/phc_test/config']);
    const wire = bodies.join('\n');
    expect(wire).not.toContain('secret-mail');
    expect(wire).not.toContain('Secret Name');
    expect(wire).not.toContain('+15550001111');
  });

  test('a stored session at launch: bootstrapped, no $identify, no sign-in counted', async () => {
    const analytics = newAnalytics();
    const user = supabaseUser('user-old-2', '2025-01-01T00:00:00Z', 'email');
    analytics.setUser(user); // the restore
    analytics.setUser(user, true); // the SIGNED_IN Supabase emits when it recovers the session
    analytics.screen(['projects']);

    const events = await flush(analytics);
    expect(events.map((e) => e.event)).toEqual(['$screen']);
    expect(events[0].distinct_id).toBe('user-old-2');
  });

  test('a login reports the method the person chose, not the account first provider', async () => {
    const analytics = newAnalytics();
    analytics.setUser(null);
    analytics.authStarted('google');
    analytics.setUser(supabaseUser('user-3', '2025-01-01T00:00:00Z', 'email'), true);

    const events = await flush(analytics);
    expect(events.find((e) => e.event === 'auth_completed')?.properties).toMatchObject({ kind: 'login', method: 'google' });
  });

  test('a callback link sign-in takes its method from the provider', async () => {
    const analytics = newAnalytics();
    analytics.setUser(null);
    analytics.authStarted();
    analytics.setUser(supabaseUser('user-4', '2025-01-01T00:00:00Z', 'sso:3f2a'), true);

    const events = await flush(analytics);
    expect(events.find((e) => e.event === 'auth_completed')?.properties).toMatchObject({ kind: 'login', method: 'sso' });
  });

  test('Android Google: the callback link keeps the method the button set', async () => {
    const analytics = newAnalytics();
    analytics.setUser(null);
    analytics.authStarted('google'); // the button
    analytics.authStarted(); // the callback link that brings the session back
    analytics.authRejected();
    analytics.authStarted('google');
    analytics.authStarted();
    analytics.setUser(supabaseUser('user-7', '2025-01-01T00:00:00Z', 'email'), true);

    const events = await flush(analytics);
    expect(events.find((e) => e.event === 'auth_rejected')?.properties).toMatchObject({ method: 'google' });
    expect(events.find((e) => e.event === 'auth_completed')?.properties).toMatchObject({ kind: 'login', method: 'google' });
  });

  test('a rejected new person is counted anonymously', async () => {
    const analytics = newAnalytics();
    analytics.setUser(null);
    analytics.authStarted('google');
    analytics.authRejected();
    analytics.setUser(null); // the sign-out that follows

    const events = await flush(analytics);
    expect(events.map((e) => e.event)).toEqual(['auth_rejected']);
    expect(events[0].properties).toMatchObject({ method: 'google', reason: 'no_account' });
  });

  test('sign-out starts a new anonymous visitor that keeps the three properties', async () => {
    const analytics = newAnalytics();
    analytics.setUser(supabaseUser('user-5', '2025-01-01T00:00:00Z', 'email'));
    analytics.setUser(null);
    analytics.screen(['auth']);

    const events = await flush(analytics);
    expect(events).toHaveLength(1);
    expect(events[0].distinct_id).not.toBe('user-5');
    expect(events[0].properties).toMatchObject({ environment: 'local', platform: 'ios', app_version: '1.6.65' });
  });

  test('an event outside the closed list never leaves the phone', async () => {
    const analytics = newAnalytics();
    analytics.setUser(null);
    analytics.client()?.capture('Application Installed', { version: '1.6.65' });
    analytics.track('app_opened', { launch: 'resume' });

    const events = await flush(analytics);
    expect(events.map((e) => e.event)).toEqual(['app_opened']);
  });

  test('a build that must not report creates no client', () => {
    const analytics = createAnalytics(null, { platform: 'ios', appVersion: '1.6.65' });
    analytics.setUser(supabaseUser('user-6', '2025-01-01T00:00:00Z', 'email'), true);
    analytics.track('app_opened', { launch: 'cold' });
    expect(analytics.client()).toBeNull();
  });
});
