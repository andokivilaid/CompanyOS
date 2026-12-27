/**
 * The root hosts only the signed-in app needs stay unmounted until their cause,
 * so their chunks never download on a signed-out public page (KRTX-6110).
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, createElement, lazy, Suspense, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ url: 'https://kortix.test/' });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  sessionStorage: win.sessionStorage,
});

let pathname = '/';
let user: { id: string } | null = null;
let desktop = false;

mock.module('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
}));
mock.module('next/dynamic', () => ({
  default: (load: () => Promise<ComponentType>) => {
    const Loaded = lazy(async () => ({ default: await load() }));
    return () => createElement(Suspense, { fallback: null }, createElement(Loaded));
  },
}));
mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => ({ user }) }));
const realDesktop = await import('@kortix/ui/internal/lib/desktop');
mock.module('@kortix/ui/internal/lib/desktop', () => ({ ...realDesktop, isDesktop: () => desktop }));

const host = (name: string) =>
  function Host() {
    return createElement('i', { 'data-host': name });
  };
mock.module('@/components/localhost-link-interceptor', () => ({ LocalhostLinkInterceptor: host('links') }));
mock.module('@/components/turn-attention-badge', () => ({ TurnAttentionBadge: host('turn-badge') }));
mock.module('@/components/impersonation/impersonation-banner', () => ({ ImpersonationBanner: host('acting-as') }));
mock.module('@/components/announcements/maintenance-banner-host', () => ({ MaintenanceBannerHost: host('maintenance') }));
mock.module('@/components/pwa/pwa-client', () => ({ PwaClient: host('pwa') }));
mock.module('@/components/desktop/desktop-url-prompt', () => ({ DesktopUrlPrompt: host('desktop-url') }));
mock.module('@/components/analytics/posthog-host', () => ({ PostHogHost: host('posthog') }));
mock.module('@/components/analytics/route-change-tracker', () => ({ RouteChangeTracker: host('routes') }));
mock.module('@/components/analytics/auth-event-tracker', () => ({ AuthEventTracker: host('auth-events') }));
mock.module('@/components/analytics/screen-timing-host', () => ({ ScreenTimingHost: host('screen-timing') }));

const { RootClientHosts, RootQueryHosts } = await import('./root-client-hosts');
const { clearImpersonationSession, setImpersonationSession } = await import('@kortix/sdk');

let root: Root;
let container: { querySelectorAll(selector: string): Iterable<{ getAttribute(name: string): string | null }> };

const App = () => createElement('div', null, createElement(RootClientHosts, { vercel: false }), createElement(RootQueryHosts));

async function render(): Promise<string[]> {
  await act(async () => root.render(createElement(App)));
  // One more pass for the lazy hosts' chunks.
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
  return [...container.querySelectorAll('[data-host]')].map((node) => node.getAttribute('data-host') ?? '');
}

beforeEach(() => {
  pathname = '/';
  user = null;
  desktop = false;
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  container = node;
  root = createRoot(node as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearImpersonationSession();
});

test('a signed-out landing mounts the common hosts and none of the app ones', async () => {
  const hosts = await render();
  expect(hosts).toEqual(
    expect.arrayContaining(['posthog', 'routes', 'auth-events', 'pwa', 'maintenance', 'screen-timing']),
  );
  expect(hosts).not.toContain('links');
  expect(hosts).not.toContain('turn-badge');
  expect(hosts).not.toContain('acting-as');
});

test('sandbox and artifact links are handled on every page with workspace content, signed in or not', async () => {
  for (const path of ['/workspaces/p/sessions/s', '/de/workspaces/p', '/share/session/token', '/admin']) {
    pathname = path;
    expect(await render(), path).toContain('links');
  }
  pathname = '/pricing';
  expect(await render()).not.toContain('links');
});

test('the finished-turn badge follows the user, and the desktop shell has it signed out too', async () => {
  expect(await render()).not.toContain('turn-badge');
  user = { id: 'u' };
  expect(await render()).toContain('turn-badge');
  user = null;
  desktop = true;
  expect(await render()).toContain('turn-badge');
});

test('the act-as banner mounts with a grant on any page, and stays to finish its exit', async () => {
  expect(await render()).not.toContain('acting-as');
  await act(async () =>
    setImpersonationSession({
      grantId: 'g',
      accountId: 'a',
      accountName: 'Example',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  expect(await render()).toContain('acting-as');
  // Exit clears the grant first; the banner's own callback then reloads the page.
  await act(async () => clearImpersonationSession());
  expect(await render()).toContain('acting-as');
});
