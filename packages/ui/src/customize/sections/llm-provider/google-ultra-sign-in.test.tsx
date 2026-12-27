/**
 * KRTX-5772: Providers → Google with the `google_ai_ultra` flag on. A Google AI
 * Ultra plan login is listed with the Gemini keys. When Google revokes it, the
 * gateway marks it (`needs_reauth_at`); the row says so and its owner signs in
 * again in place: the sign-in starts with `resource_id`, so the connection
 * keeps its id, label, access and session selections. A canceled sign-in
 * stores nothing and says why.
 *
 * Mounts the sign-in card and the key list wired as `ProviderSheet` wires them,
 * against `happy-dom`; the list hook, the auth context and the SDK sign-in
 * calls are stubs.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.localStorage = win.localStorage;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}
// The consent page opens in a new tab; the test has none.
win.open = () => null;

const { createRoot } = await import('react-dom/client');

const ME = 'user-1';
const REVOKED_AT = '2026-12-15T08:00:00.000Z';
type Row = { secret_id: string; label: string; created_by?: string; needs_reauth_at?: string | null };
let rows: Row[] = [];
const starts: Array<[string, string, unknown]> = [];
const completions: Array<[string, string, unknown]> = [];
let completeAnswer: { status: 'success' } | { status: 'failed'; error: string } = { status: 'success' };

const resource = (row: Row) => ({
  provider_id: 'google',
  name: 'GOOGLE_GENERATIVE_AI_API_KEY',
  access_mode: 'members',
  project_id: 'p1',
  active: true,
  created_by: ME,
  created_at: '2026-12-14T00:00:00.000Z',
  updated_at: '2026-12-14T00:00:00.000Z',
  granted_user_ids: [ME],
  can_use: true,
  cooldown_until: null,
  needs_reauth_at: null,
  status: 'ok',
  verification: null,
  ...row,
});

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  listAccountMembers: async () => [],
  startWorkspaceProviderOAuth: async (projectId: string, provider: string, input: unknown) => {
    starts.push([projectId, provider, input]);
    return { flow_id: 'sealed-flow', verification_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s', user_code: null, expires_at: 0, interval_ms: 0 };
  },
  completeWorkspaceProviderOAuth: async (projectId: string, provider: string, input: unknown) => {
    completions.push([projectId, provider, input]);
    return completeAnswer;
  },
}));
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  refreshProjectProviderState: () => undefined,
  useAccountSecretResources: () => ({
    data: { secrets: rows.map(resource) },
    isSuccess: true,
    isLoading: false,
    isError: false,
    isFetching: false,
    dataUpdatedAt: Date.parse('2026-12-15T09:00:00.000Z'),
    refetch: async () => ({ data: { secrets: rows.map(resource) } }),
  }),
}));
const realUiProvider = { ...(await import('../../../providers/ui-provider')) };
mock.module('../../../providers/ui-provider', () => ({ ...realUiProvider, useUiViewer: () => ({ id: ME, email: 'ada@example.com' }) }));
const projectCan = await import('../../../internal/lib/use-project-can');
mock.module('../../../internal/lib/use-project-can', () => ({ ...projectCan, useProjectCan: () => ({ allowed: true }) }));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider: NextIntlClientProvider } = await import('../../../test-utils/intl');
const messages = (await import('../../../../../../apps/web/translations/en.json')).default;
const { AccountSecretResourcesPanel } = await import('../view/account-secret-resources-panel');
const { GoogleUltraSignIn, useGoogleUltraSignIn } = await import('./google-ultra-sign-in');

/** The Google body of `ProviderSheet` with the flag on: the sign-in card above the key list. */
function GoogleBody() {
  const signIn = useGoogleUltraSignIn('p1');
  return (
    <>
      <GoogleUltraSignIn signIn={signIn} />
      <AccountSecretResourcesPanel accountId="account-1" projectId="p1" providerId="google" providerName="Google"
        envVar="GOOGLE_GENERATIVE_AI_API_KEY" canWrite reconnectLogin={(secret) => void signIn.start(secret)} />
    </>
  );
}

let root: Root | null = null;
function mount() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
          <GoogleBody />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  rows = [];
  starts.length = 0;
  completions.length = 0;
  completeAnswer = { status: 'success' };
  document.body.innerHTML = '';
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
/** The connection rows: the key list's items, not the sign-in steps. */
const connections = () => [...document.querySelectorAll('section[aria-label="Google API keys"] ul > li')];
const buttonsIn = (element: Element) => [...element.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
const buttonNamed = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function pasteAddress(address: string) {
  const input = document.querySelector<HTMLInputElement>('[data-provider-claude-code] input')!;
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(input, address);
    input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () => buttonNamed('Connect')!.click());
  await settle();
}

describe('a Google AI Ultra login Google revoked', () => {
  test('its row says it needs reconnection and offers its owner Reconnect; a working login does not', () => {
    rows = [
      { secret_id: 'revoked', label: 'Google AI Ultra · Ada', needs_reauth_at: REVOKED_AT },
      { secret_id: 'working', label: 'Google AI Ultra · Ada 2' },
      { secret_id: 'colleague', label: 'Google AI Ultra · Bo', created_by: 'user-2', needs_reauth_at: REVOKED_AT },
    ];
    mount();
    const [revoked, working, colleague] = connections();
    expect(revoked?.textContent).toContain('Needs reconnection');
    expect(buttonsIn(revoked!)).toContain('Reconnect');
    expect(working?.textContent).not.toContain('Needs reconnection');
    expect(buttonsIn(working!)).not.toContain('Reconnect');
    // Only its owner can sign their Google account in again.
    expect(colleague?.textContent).toContain('Needs reconnection');
    expect(buttonsIn(colleague!)).not.toContain('Reconnect');
  });

  test('Reconnect signs in again into the same connection: resource_id, no new label or sharing', async () => {
    rows = [{ secret_id: 'revoked', label: 'Google AI Ultra · Ada', needs_reauth_at: REVOKED_AT }];
    mount();
    await act(async () => buttonNamed('Reconnect', connections()[0])!.click());
    await settle();
    expect(starts).toEqual([['p1', 'google', { resourceId: 'revoked' }]]);
    expect(document.body.textContent).toContain('Reconnect Google AI Ultra · Ada');

    await pasteAddress('http://127.0.0.1:8765/oauth2callback?state=s&code=synthetic-code');
    expect(completions).toEqual([['p1', 'google', { flowId: 'sealed-flow', callbackUrl: 'http://127.0.0.1:8765/oauth2callback?state=s&code=synthetic-code' }]]);
    // Done: the card is back to its sign-in button.
    expect(buttonNamed('Sign in with Google')).toBeDefined();
  });
});

describe('a new sign-in', () => {
  test('starts a private connection named for its owner', async () => {
    mount();
    await act(async () => buttonNamed('Sign in with Google')!.click());
    await settle();
    expect(starts).toEqual([['p1', 'google', { resourceLabel: 'Google AI Ultra · ada', sharing: expect.objectContaining({ mode: 'private' }) }]]);
  });

  test('a canceled consent shows why and leaves the sign-in to start over', async () => {
    completeAnswer = { status: 'failed', error: 'You canceled the Google sign-in. Nothing was connected.' };
    mount();
    await act(async () => buttonNamed('Sign in with Google')!.click());
    await settle();
    await pasteAddress('http://127.0.0.1:8765/oauth2callback?state=s&error=access_denied');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('You canceled the Google sign-in. Nothing was connected.');
    expect(buttonNamed('Sign in with Google')).toBeDefined();
  });
});
