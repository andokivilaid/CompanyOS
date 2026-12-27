import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { createElement, Fragment, lazy, Suspense } from 'react';
import { act, create } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-1386: a verified TOTP factor must be enforced. These tests pin the two
 * enforcement surfaces:
 *
 * - `MfaGate` — mounted in the `(app)` shell. An aal1 session with a verified
 *   TOTP factor gets the challenge INSTEAD of the app; nothing of the app
 *   renders or fetches until the code verifies.
 * - `MfaStepUpPrompt` — the per-action step-up dialog, mounted here as the root
 *   layout mounts it (`SecurityPromptHosts`): it loads and opens on
 *   `kortix:mfa-required` and stays dismissible.
 * - `requestMfaStepUp` — the shared "run now, or after the code verifies"
 *   helper the Security tab uses for remove-factor / sign-out-other-devices.
 *
 * The Supabase client is mocked and the REAL `supabaseMFAService` runs, so the
 * gate decision goes through the real `getAAL` answer and the verify through
 * the real `challengeAndVerify` call shape (`factorId` + `code`).
 */

// ─── Holders ────────────────────────────────────────────────────────────────
let authState: { bootstrapError?: Error; session: unknown; user: unknown; isLoading: boolean };
let session: unknown;
let user: { created_at?: string; factors?: Array<Record<string, unknown>> } | null;
let aal: {
  data?: { currentLevel?: string | null; nextLevel?: string | null } | null;
  error?: { message: string } | null;
};
let challengeAndVerifyResponse: { data: unknown; error: { message: string } | null };
let aalHang: Promise<void> | null = null;
let verifyHang: Promise<void> | null = null;
const challengeAndVerifyCalls: Array<{ factorId: string; code: string }> = [];
const signOutCalls: string[] = [];

mock.module('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({ data: { session } }),
      getUser: async () => ({ data: { user }, error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => {
          if (aalHang) await aalHang;
          return aal;
        },
      },
    },
  }),
}));

// The verify runs server-side (POST /api/auth/mfa-verify): the aal2 session
// lands in the HttpOnly cookie, never in this page. The route refuses a wrong
// code with 422, which the real client throws as an `AuthRouteError`.
const { AuthRouteError } = await import('@/lib/auth/session-api');
mock.module('@/lib/auth/session-api', () => ({
  AuthRouteError,
  verifyMfaCode: async (args: { factorId: string; code: string }) => {
    challengeAndVerifyCalls.push(args);
    if (verifyHang) await verifyHang;
    if (challengeAndVerifyResponse.error) throw new AuthRouteError(challengeAndVerifyResponse.error.message, 422);
    // The server upgrades the session BEFORE it answers, so the onSuccess
    // refetch of the AAL answer must see aal2 here.
    aal = { data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null };
    return { access_token: 'aal2', expires_at: 4102444800, user: { id: 'u' } };
  },
}));

mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => authState }));
mock.module('@/lib/auth-token', () => ({ invalidateTokenCache: () => {} }));
mock.module('@/lib/auth/perform-sign-out', () => ({
  performSignOut: async () => {
    signOutCalls.push('performed');
  },
}));

const COPY: Record<string, string> = {
  title: 'Verify it is you',
  gateDescription: 'Your account has two-factor authentication on.',
  actionDescription: 'This action needs two-factor authentication.',
  codeLabel: '6-digit code',
  cancel: 'Cancel',
  verify: 'Verify',
  signOut: 'Sign out',
  verified: 'Verified',
  invalidCode: 'That code did not work.',
  noFactorTitle: 'Set up two-factor authentication',
  noFactorDescription: 'This action needs two-factor authentication.',
  setUp: 'Set up authenticator',
};
mock.module('@/i18n/use-translations', () => ({
  useTranslations: () => Object.assign((key: string) => COPY[key] ?? key, { raw: (key: string) => COPY[key] ?? key }),
}));

const routerPushes: string[] = [];
// A click on the link records its href, standing in for the client navigation.
mock.module('next/link', () => ({
  default: ({ href, onClick, children }: { href: string; onClick?: () => void; children?: React.ReactNode }) =>
    createElement(
      'a',
      {
        href,
        onClick: () => {
          onClick?.();
          routerPushes.push(href);
        },
      },
      children,
    ),
}));

const toasts: string[] = [];
const uiToastMock = () => ({
  successToast: (message: string) => toasts.push(`success:${message}`),
  errorToast: (message: string) => toasts.push(`error:${message}`),
  warningToast: (message: string) => toasts.push(`warning:${message}`),
});
mock.module('@kortix/ui/toast', uiToastMock);

// The real Dialog reaches through portals and the z-stack; these tests
// assert the gate's decisions, not the overlay. A conditional render keeps the
// tree assertable.
const host = (tag: string) =>
  function Host({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) {
    return createElement(tag, props, children);
  };
const uiDialogMock = () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? createElement('div', { 'data-dialog': 'open' }, children) : null,
  DialogContent: host('section'),
  DialogDescription: host('p'),
  DialogTitle: host('h2'),
});
const realDialog = await import('@kortix/ui/dialog');
mock.module('@kortix/ui/dialog', () => ({ ...realDialog, ...uiDialogMock() }));
const uiButtonMock = () => ({
  Button: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    createElement('button', props, children),
});
const realButton = await import('@kortix/ui/button');
mock.module('@kortix/ui/button', () => ({ ...realButton, ...uiButtonMock() }));
const uiDotMatrixSessionDotMatrixMock = () => ({
  SessionDotMatrix: () => createElement('span', null, 'matrix'),
});
mock.module('@kortix/ui/dot-matrix/session-dot-matrix', uiDotMatrixSessionDotMatrixMock);
const uiKortixLogoMock = () => ({ KortixLogo: host('svg') });
mock.module('@kortix/ui/kortix-logo', uiKortixLogoMock);
const uiLoadingMock = () => ({
  default: (props: Record<string, unknown>) => createElement('span', props, 'loading'),
});
mock.module('@kortix/ui/loading', uiLoadingMock);
// input-otp reads `document`, which react-test-renderer has none of: one plain input
// stands in, with the library's `onChange(value)` contract.
const uiInputOtpMock = () => ({
  InputOTP: ({ onChange, children: _children, containerClassName: _c, maxLength: _m, pattern: _p, ...props }: {
    onChange?: (value: string) => void;
    [key: string]: unknown;
  }) =>
    createElement('input', {
      ...props,
      onChange: (e: { target: { value: string } }) => onChange?.(e.target.value),
    }),
  InputOTPGroup: host('div'),
  InputOTPSlot: host('div'),
  InputOTPSeparator: host('div'),
  REGEXP_ONLY_DIGITS: '^\\d+$',
});
mock.module('@kortix/ui/input-otp', uiInputOtpMock);

mock.module('@phosphor-icons/react', () => ({
  ShieldCheckIcon: host('svg'),
  ShieldWarningIcon: host('svg'),
}));

// The app's provider wires the SDK on mount; these tests need only its QueryClient.
mock.module('@/lib/kortix-config', () => ({ ensureKortixConfigured: () => {} }));

// `next/dynamic` outside Next is its server build, which never loads: the same lazy import, client-side.
mock.module('next/dynamic', () => ({
  default: (load: () => Promise<React.ComponentType>) => {
    const Loaded = lazy(async () => ({ default: await load() }));
    return () => createElement(Suspense, { fallback: null }, createElement(Loaded));
  },
}));

const { QueryClient, QueryClientProvider, useMutation } = await import('@tanstack/react-query');
const { ReactQueryProvider } = await import('@/app/react-query-provider');
const { MfaGate, requestMfaStepUp } = await import('./mfa-step-up');
const { SecurityPromptHosts } = await import('./security-prompt-hosts');
const { clearPendingMfaAction } = await import('@kortix/ui/internal/auth/mfa-pending-action');

// ─── Render helpers ─────────────────────────────────────────────────────────
// bun test has no `window`; the repo pattern installs a minimal shim. A fresh
// EventTarget per test also discards every `{ once: true }` step-up listener.
const originalWindow = globalThis.window;
beforeEach(() => {
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis;
});
afterEach(() => {
  globalThis.window = originalWindow;
});

type TestInstance = {
  type?: unknown;
  props?: Record<string, unknown> | null;
  children?: Array<TestInstance | string>;
};

/** All descendent text of an instance, text nodes included. */
const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const n = node as TestInstance;
  if (n == null) return '';
  return textOf(n.children ?? []);
};

const serialize = (root: unknown): string => JSON.stringify(root);

/** Every button descendent, via the instance tree so `props.onClick` stays callable. */
const buttons = (renderer: unknown): TestInstance[] => {
  const found: TestInstance[] = [];
  const visit = (node: unknown): void => {
    const n = node as TestInstance;
    if (n == null || typeof n !== 'object') return;
    if (n.type === 'button') found.push(n);
    (n.children ?? []).forEach(visit);
  };
  const start = (renderer as { root?: unknown }).root ?? renderer;
  visit(start);
  return found;
};

const input = (renderer: unknown): TestInstance | undefined => {
  const found: TestInstance[] = [];
  const visit = (node: unknown): void => {
    const n = node as TestInstance;
    if (n == null || typeof n !== 'object') return;
    if (n.type === 'input') found.push(n);
    (n.children ?? []).forEach(visit);
  };
  const start = (renderer as { root?: unknown }).root ?? renderer;
  visit(start);
  return found[0];
};

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(
  element: React.ReactElement,
): Promise<NonNullable<ReturnType<typeof create>>> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let root: ReturnType<typeof create> | undefined;
  await act(async () => {
    root = create(createElement(QueryClientProvider, { client }, element));
  });
  await settle();
  if (!root) throw new Error('mount produced no root');
  return root;
}

const APP = createElement('p', null, 'APP CONTENT');

async function enterAndVerify(root: unknown, value: string): Promise<void> {
  const code = input(root);
  if (!code) throw new Error('no code input');
  await act(async () => {
    (code.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
  });
  const verify = buttons(root).find((b) => textOf(b.props?.children).endsWith('Verify'));
  if (!verify) throw new Error('no Verify button');
  await act(async () => {
    (verify.props?.onClick as () => void)();
  });
  await settle();
}

const verifiedTotpAal = () => {
  session = { access_token: 't' };
  user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'verified' }] };
  aal = { data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null };
};

beforeEach(() => {
  authState = { session: { user: { id: 'u' } }, user: { id: 'u' }, isLoading: false };
  session = null;
  user = null;
  aal = { data: null, error: null };
  challengeAndVerifyResponse = { data: {}, error: null };
  aalHang = null;
  verifyHang = null;
  challengeAndVerifyCalls.length = 0;
  signOutCalls.length = 0;
  toasts.length = 0;
  routerPushes.length = 0;
});

// ─── MfaGate ────────────────────────────────────────────────────────────────
describe('MfaGate', () => {
  test('a failed session check keeps the retry screen in place of protected content', async () => {
    authState = { session: null, user: null, isLoading: false, bootstrapError: new Error('Session check failed') };
    const root = await mount(createElement(MfaGate, null, APP));
    expect(serialize(root)).toContain('Session check failed');
    expect(serialize(root)).not.toContain('APP CONTENT');
  });

  test('an aal1 session with a verified TOTP factor gets the challenge instead of the app', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).not.toContain('APP CONTENT');
    expect(input(root)).toBeDefined();
    // Non-dismissible: no Cancel, but the sign-out escape hatch stays.
    expect(buttons(root).map((b) => textOf(b.props?.children))).not.toContain('Cancel');
    expect(buttons(root).map((b) => textOf(b.props?.children))).toContain('Sign out');
  });

  test('the sign-out escape hatch signs the session out', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));
    const signOut = buttons(root).find((b) => textOf(b.props?.children) === 'Sign out');
    if (!signOut) throw new Error('no Sign out button');
    await act(async () => {
      (signOut.props?.onClick as () => void)();
    });
    expect(signOutCalls).toEqual(['performed']);
  });

  test('entering the code challenges the TOTP factor, then the app renders', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));

    const code = input(root);
    if (!code) throw new Error('no code input');
    await act(async () => {
      (code.props?.onChange as (e: { target: { value: string } }) => void)({
        target: { value: '654321' },
      });
    });
    const verify = buttons(root).find((b) => textOf(b.props?.children) === 'Verify');
    if (!verify) throw new Error('no Verify button');
    await act(async () => {
      (verify.props?.onClick as () => void)();
    });
    await settle();

    expect(challengeAndVerifyCalls).toEqual([{ factorId: 'f-totp', code: '654321' }]);
    expect(signOutCalls).toEqual([]);

    // The verify minted an aal2 session (the mock does); the onSuccess
    // invalidation refetched the AAL answer, which is what releases the gate.
    await settle();
    expect(serialize(root)).toContain('APP CONTENT');
  });

  // 2026-10-17: a user had to enter the code twice. A correct code showed
  // "Verified" but left the prompt up, emptied: the gate waited for a fresh
  // AAL read (a getUser network call), and a read that failed kept the old
  // aal1 answer. A correct code is the aal2 answer; the gate leaves at once.
  test('a correct code releases the gate at once, while the AAL re-read is still in flight', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));
    aalHang = new Promise(() => {});
    await enterAndVerify(root, '654321');

    expect(toasts).toContain('success:Verified');
    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();
  });

  test('a failed AAL re-read after a correct code does not bring the prompt back', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));
    // The next getAAL throws ("User not found"), as a failed getUser does.
    user = null;
    await enterAndVerify(root, '654321');
    await settle();

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();
  });

  test('Verify shows the session dot matrix while the code is checked', async () => {
    verifiedTotpAal();
    verifyHang = new Promise(() => {});
    const root = await mount(createElement(MfaGate, null, APP));
    await enterAndVerify(root, '654321');

    expect(serialize(root)).toContain('matrix');
    expect(serialize(root)).not.toContain('APP CONTENT');
  });

  test('accepts authenticator codes pasted with a space or dash between groups', async () => {
    verifiedTotpAal();
    const root = await mount(createElement(MfaGate, null, APP));
    const transformPaste = input(root)?.props?.pasteTransformer as (pasted: string) => string;
    await enterAndVerify(root, transformPaste(' 012-345\n'));

    expect(challengeAndVerifyCalls).toEqual([{ factorId: 'f-totp', code: '012345' }]);
    expect(transformPaste('012 345')).toBe('012345');
  });

  test('a wrong code shows the inline error and keeps the gate up', async () => {
    verifiedTotpAal();
    challengeAndVerifyResponse = { data: null, error: { message: 'Invalid TOTP code entered' } };
    const root = await mount(createElement(MfaGate, null, APP));
    await enterAndVerify(root, '111111');

    expect(serialize(root)).toContain('That code did not work.');
    expect(input(root)?.props?.['aria-invalid']).toBe(true);
    expect(input(root)?.props?.['aria-describedby']).toBe('mfa-code-error');
    expect(serialize(root)).not.toContain('APP CONTENT');
  });

  test('holds the app behind the loading frame while the auth bootstrap has not resolved', async () => {
    verifiedTotpAal();
    authState = { session: null, user: null, isLoading: true };
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).not.toContain('APP CONTENT');
    expect(serialize(root)).toContain('loading');
    expect(input(root)).toBeUndefined();
  });

  test('holds the app behind the loading frame while the AAL answer has not landed', async () => {
    verifiedTotpAal();
    aalHang = new Promise(() => {});
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).not.toContain('APP CONTENT');
    expect(serialize(root)).toContain('loading');
    expect(input(root)).toBeUndefined();
  });

  test('a failed AAL read fails open: the app renders and no dialog opens', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'verified' }] };
    aal = { data: null, error: { message: 'upstream down' } };
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();
  });

  test('an aal2 session renders the app with no dialog', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'verified' }] };
    aal = { data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null };
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();
  });

  test('an aal1 session with nothing verified enrolled renders the app (enrollment path)', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'unverified' }] };
    aal = { data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null };
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();
  });

  test('a verified phone factor alone does not gate (its challenge needs an SMS round trip)', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-phone', factor_type: 'phone', status: 'verified' }] };
    aal = { data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null };
    const root = await mount(createElement(MfaGate, null, APP));

    expect(serialize(root)).toContain('APP CONTENT');
  });
});

// ─── Under the app's QueryClient ────────────────────────────────────────────
// KRTX-5811: the app's default mutation `onError` toasts every failed mutation
// ("Failed to perform action: …"). A wrong code added that toast on top of the
// inline error. The real `ReactQueryProvider` runs here, so its default
// `onError` is the one under test.
// KRTX-5812: the QueryClient sends a failed mutation once more unless it failed
// with a 4xx (`lib/query-retry.ts`). A wrong code is final: sent again, it
// counts a second attempt against the verify rate limit and the inline error
// waits for the retry.
describe('MfaGate under the app QueryClient', () => {
  // The provider retries a plain Error once, after a 1 s delay: a fake clock
  // runs that retry without sleeping.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  /** Run `ms` of the fake clock in 10 ms steps, flushing React between them. */
  async function tick(ms = 5_000): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      await act(async () => {
        jest.advanceTimersByTime(10);
      });
    }
  }

  test('a wrong code shows only the inline error; another failed mutation still toasts', async () => {
    verifiedTotpAal();
    challengeAndVerifyResponse = { data: null, error: { message: 'Invalid TOTP code entered' } };
    let failOther = () => {};
    function OtherMutation() {
      const other = useMutation({
        mutationFn: async () => {
          throw new Error('rename refused');
        },
      });
      failOther = () => other.mutate();
      return null;
    }
    let root: ReturnType<typeof create> | undefined;
    await act(async () => {
      root = create(
        createElement(ReactQueryProvider, null, createElement(OtherMutation), createElement(MfaGate, null, APP)),
      );
    });
    await tick();
    const code = input(root);
    if (!code) throw new Error('no code input');
    await act(async () => {
      (code.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: '111111' } });
    });
    const verify = buttons(root).find((b) => textOf(b.props?.children).endsWith('Verify'));
    if (!verify) throw new Error('no Verify button');
    await act(async () => {
      (verify.props?.onClick as () => void)();
    });
    await tick();

    expect(serialize(root)).toContain('That code did not work.');
    expect(toasts).toEqual([]);

    await act(async () => failOther());
    await tick();
    expect(toasts).toEqual(['error:Failed to perform action: rename refused']);
  });

  test('a wrong code reaches the verify route once and shows the inline error without a retry wait', async () => {
    verifiedTotpAal();
    challengeAndVerifyResponse = { data: null, error: { message: 'Invalid TOTP code entered' } };
    let root: ReturnType<typeof create> | undefined;
    await act(async () => {
      root = create(createElement(ReactQueryProvider, null, createElement(MfaGate, null, APP)));
    });
    await tick(100);
    const code = input(root);
    if (!code) throw new Error('no code input');
    await act(async () => {
      (code.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: '111111' } });
    });
    const verify = buttons(root).find((b) => textOf(b.props?.children).endsWith('Verify'));
    if (!verify) throw new Error('no Verify button');
    await act(async () => {
      (verify.props?.onClick as () => void)();
    });
    // Well inside the 1 s mutation retry delay.
    await tick(100);
    expect(serialize(root)).toContain('That code did not work.');
    expect(challengeAndVerifyCalls).toEqual([{ factorId: 'f-totp', code: '111111' }]);

    // Past every retry delay: still one call.
    await tick(3_000);
    expect(challengeAndVerifyCalls).toHaveLength(1);
  });
});

// ─── MfaStepUpPrompt (the per-action step-up) ───────────────────────────────
describe('MfaStepUpPrompt', () => {
  test('opens the dismissible dialog on kortix:mfa-required and keeps the app rendered', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'verified' }] };
    aal = { data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null };
    const root = await mount(createElement(Fragment, null, APP, createElement(SecurityPromptHosts)));

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeUndefined();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('kortix:mfa-required'));
    });
    await settle();

    expect(serialize(root)).toContain('APP CONTENT');
    expect(input(root)).toBeDefined();
    expect(buttons(root).map((b) => textOf(b.props?.children))).toContain('Cancel');
  });

  test('Cancel closes the dialog without verifying', async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [{ id: 'f-totp', factor_type: 'totp', status: 'verified' }] };
    aal = { data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null };
    const root = await mount(createElement(Fragment, null, APP, createElement(SecurityPromptHosts)));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('kortix:mfa-required'));
    });
    await settle();

    const cancel = buttons(root).find((b) => textOf(b.props?.children) === 'Cancel');
    if (!cancel) throw new Error('no Cancel button');
    await act(async () => {
      (cancel.props?.onClick as () => void)();
    });
    await settle();

    expect(input(root)).toBeUndefined();
    expect(challengeAndVerifyCalls).toEqual([]);

    // The next refused request asks again.
    await act(async () => {
      window.dispatchEvent(new CustomEvent('kortix:mfa-required'));
    });
    await settle();
    expect(input(root)).toBeDefined();
  });
});

describe('MfaStepUpPrompt with no factor enrolled', () => {
  const openNoFactor = async () => {
    session = { access_token: 't' };
    user = { created_at: '2020-01-01T00:00:00.000Z', factors: [] };
    aal = { data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null };
    const root = await mount(createElement(Fragment, null, APP, createElement(SecurityPromptHosts)));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('kortix:mfa-required'));
    });
    await settle();
    return root;
  };
  // The control is a <button>, or a <Button asChild> wrapping a link: press
  // whichever carries the click handler.
  const press = async (root: ReturnType<typeof create>, label: string) => {
    const [button] = root.root.findAll(
      (n) => (n.type === 'button' || n.type === 'a') && typeof n.props.onClick === 'function' && textOf(n.props.children) === label,
    );
    if (!button) throw new Error(`no ${label} control`);
    await act(async () => {
      (button.props?.onClick as () => void)();
    });
    await settle();
  };

  test('asks for setup instead of a code, with a set-up action next to Cancel', async () => {
    const root = await openNoFactor();

    expect(input(root)).toBeUndefined();
    expect(textOf(root.toJSON())).toContain('Set up two-factor authentication');
    expect(textOf(root.toJSON())).not.toContain('This action needs two-factor authentication.This action');
    expect(buttons(root).map((b) => textOf(b))).toEqual(['Cancel', 'Set up authenticator']);
  });

  test('set-up closes the dialog and navigates to /settings/security', async () => {
    const root = await openNoFactor();
    await press(root, 'Set up authenticator');

    expect(routerPushes).toEqual(['/settings/security']);
    expect(serialize(root)).not.toContain('Set up authenticator');
  });

  test('set-up drops the armed action: it never runs after a later verification', async () => {
    const ran: string[] = [];
    const root = await openNoFactor();
    requestMfaStepUp(true, () => ran.push('action'));
    await settle();
    await press(root, 'Set up authenticator');
    window.dispatchEvent(new CustomEvent('kortix:mfa-verified'));

    expect(ran).toEqual([]);
  });
});

// ─── requestMfaStepUp ───────────────────────────────────────────────────────
describe('requestMfaStepUp', () => {
  const events: string[] = [];
  const record = (name: string) => () => events.push(name);

  beforeEach(() => {
    events.length = 0;
    window.addEventListener('kortix:mfa-required', record('required'));
    window.addEventListener('kortix:mfa-verified', record('verified'));
  });
  test('runs the action immediately when no challenge is owed', () => {
    const ran: string[] = [];
    requestMfaStepUp(false, () => ran.push('now'));
    expect(ran).toEqual(['now']);
    expect(events).toEqual([]);
  });

  test('opens the step-up first and runs the action once the code verifies', () => {
    const ran: string[] = [];
    requestMfaStepUp(true, () => ran.push('after'));
    expect(events).toEqual(['required']);
    expect(ran).toEqual([]);

    window.dispatchEvent(new CustomEvent('kortix:mfa-verified'));
    expect(ran).toEqual(['after']);
    // The listener is once-only: a second verified event runs nothing.
    window.dispatchEvent(new CustomEvent('kortix:mfa-verified'));
    expect(ran).toEqual(['after']);
  });

  test('a cancelled action never runs at a later verification', () => {
    const ran: string[] = [];
    requestMfaStepUp(true, () => ran.push('remove-factor'));
    clearPendingMfaAction(); // the dialog was cancelled
    requestMfaStepUp(true, () => ran.push('sign-out-others'));
    window.dispatchEvent(new CustomEvent('kortix:mfa-verified'));
    expect(ran).toEqual(['sign-out-others']);
  });
});
