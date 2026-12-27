import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider, defaultUiNavigation } from '@kortix/ui/providers/ui-provider';
import { createElement, forwardRef, type ReactNode } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Button } from '@kortix/ui/button';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5440: both doors into creating a workspace render ONE form.
 *
 *  - `/workspaces/new` and `/workspaces` with no workspace and no invite show
 *    the same create form and the same Advanced fold;
 *  - Advanced starts collapsed: no git account choice, no EU data boundary,
 *    and Create with the defaults sends a Kortix-managed workspace with no
 *    data boundary;
 *  - Advanced opens and closes from the keyboard, and a choice made inside it
 *    survives the close and is sent with the create.
 *
 * The real routes' components, the real Advanced fields, the real create hook
 * and the real SDK transport run; only `fetch` answers, with synthetic values,
 * and the account bar is a stub. The request the submit sends is what the
 * create assertions read.
 */

const requests: { method: string; path: string; body: string }[] = [];
/** What the next `POST /v1/workspaces` answers instead of the created project, once. */
let createFailure: Response | null = null;
configureKortix({
  backendUrl: 'https://create-form.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, body: String(init?.body ?? '') });
    if (url.pathname === '/v1/workspaces/git/backend') {
      return Response.json({ configured: true, operator: false });
    }
    if (url.pathname === '/v1/workspaces' && method === 'POST') {
      const failure = createFailure;
      createFailure = null;
      if (failure) return failure;
      return new Response(
        'data: {"type":"done","project":{"project_id":"created-project","account_id":"user-1"}}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({ error: `unexpected ${method} ${url.pathname}` }, { status: 500 });
  },
});

let pathname = '/workspaces/new';
const router = { push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} };
mock.module('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => pathname,
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'pr-demo@example.test', user_metadata: {} }, isLoading: false }),
}));
mock.module('@/lib/auth/use-signed-out-redirect', () => ({ useSignedOutRedirect: () => {} }));
// A first workspace: no workspace, no invite, nothing to source GitHub from.
mock.module('@kortix/ui/workspace/sidebar/use-workspace-directory', () => ({
  useWorkspaceDirectory: () => ({
    accounts: [],
    workspaces: [],
    loading: false,
    failedAccountIds: [],
    reusableAccount: null,
    githubSourceAccount: null,
    retryFailed: () => {},
  }),
}));
mock.module('@/features/workspace/project-selector/use-project-selector-data', () => ({
  useProjectSelectorData: () => ({
    accountsQuery: { isError: false },
    invitesQuery: { isLoading: false },
    invites: [],
    workspaces: [],
    openable: [],
    listsLoading: false,
    allListsFailed: false,
    retryAll: () => {},
  }),
}));
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({ useAdminRole: () => ({ data: null }) }));
mock.module('@/features/workspace/account-top-bar', () => ({
  AccountTopBar: () => createElement('header'),
}));
mock.module('@/components/desktop/desktop-close-button', () => ({
  DesktopCloseButton: () => createElement('button', { type: 'button' }),
}));

// motion/react with no DOM: render the same tag with the animation-only props
// stripped, so the swap and the Advanced fold render their current state.
const MOTION_ONLY_PROPS = new Set(['initial', 'animate', 'exit', 'transition', 'variants', 'layout']);
const motionComponents = new Proxy(
  {},
  {
    get: (_target, tag: string) =>
      forwardRef(function MotionStub(motionProps: Record<string, unknown>, ref) {
        const domProps = Object.fromEntries(
          Object.entries(motionProps).filter(([key]) => !MOTION_ONLY_PROPS.has(key)),
        );
        return createElement(tag, { ...domProps, ref });
      }),
  },
);
const realMotion = await import('motion/react');
mock.module('motion/react', () => ({
  ...realMotion,
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  LazyMotion: ({ children }: { children: ReactNode }) => <>{children}</>,
  MotionConfig: ({ children }: { children: ReactNode }) => <>{children}</>,
  m: motionComponents,
  useReducedMotion: () => true,
}));

const { NewWorkspacePage } = await import('./new-workspace-page');
const { ProjectSelector } = await import('@/features/workspace/project-selector/project-selector');

const ROUTES = [
  { path: '/workspaces/new', page: () => <NewWorkspacePage /> },
  { path: '/workspaces', page: () => <ProjectSelector /> },
] as const;

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderRoute(route: (typeof ROUTES)[number]): Promise<ReactTestRenderer> {
  pathname = route.path;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          {route.page()}
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  if (!renderer) throw new Error(`${route.path} did not render`);
  await settle();
  return renderer;
}

function byTestId(renderer: ReactTestRenderer, testId: string): ReactTestInstance | null {
  return renderer.root.findAll((node) => typeof node.type === 'string' && node.props['data-testid'] === testId)[0] ?? null;
}

function advancedTrigger(renderer: ReactTestRenderer): ReactTestInstance {
  const trigger = byTestId(renderer, 'new-workspace-advanced');
  if (!trigger) throw new Error('Advanced trigger not rendered');
  return trigger;
}

/** Enter on the focused trigger: the keyboard path, not a click. */
async function pressEnterOnAdvanced(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    advancedTrigger(renderer).props.onKeyDown({ key: 'Enter', defaultPrevented: false, preventDefault: () => {} });
  });
  await settle();
}

function euCheckbox(renderer: ReactTestRenderer): ReactTestInstance | null {
  const field = byTestId(renderer, 'create-eu-data-boundary');
  return field?.findAll((node) => typeof node.props.onCheckedChange === 'function')[0] ?? null;
}

async function submitAndReadCreate(renderer: ReactTestRenderer): Promise<Record<string, unknown>> {
  await act(async () => {
    renderer.root.findByProps({ id: 'workspace-name' }).props.onChange({ target: { value: 'Harbor Lantern' } });
  });
  const form = byTestId(renderer, 'workspace-create-form');
  if (!form) throw new Error('shared create form not rendered');
  await act(async () => {
    form.props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  const bodies = createBodies();
  expect(bodies).toHaveLength(1);
  return bodies[0] ?? {};
}

/** The body of every write the form sent; each must be the create. */
function createBodies(): Record<string, unknown>[] {
  const writes = requests.filter((request) => request.method !== 'GET');
  for (const write of writes) expect(`${write.method} ${write.path}`).toBe('POST /v1/workspaces');
  return writes.map((write) => JSON.parse(write.body));
}

/** The one rendered `role="alert"` whose text includes `text`: the create error, not the trial checkout's. */
function alertShowing(renderer: ReactTestRenderer, text: string): ReactTestInstance {
  const shows = (node: ReactTestInstance) =>
    node.children.some((child) => typeof child === 'string' && child.includes(text));
  return renderer.root.find(
    (node) => node.type === 'div' && node.props.role === 'alert' && node.findAll(shows).length > 0,
  );
}

beforeEach(() => {
  requests.length = 0;
  createFailure = null;
});

for (const route of ROUTES) {
  describe(route.path, () => {
    test('renders the shared create form with Advanced collapsed', async () => {
      const renderer = await renderRoute(route);
      expect(byTestId(renderer, 'workspace-create-form')).not.toBeNull();
      expect(advancedTrigger(renderer).props['aria-expanded']).toBe(false);
      expect(byTestId(renderer, 'create-eu-data-boundary')).toBeNull();
      expect(renderer.root.findAll((node) => node.props.id === 'workspace-source')).toHaveLength(0);
      await act(async () => renderer.unmount());
    });

    test('places the secondary Advanced action after the primary Create button', async () => {
      const renderer = await renderRoute(route);
      try {
        const form = byTestId(renderer, 'workspace-create-form');
        if (!form) throw new Error('shared create form not rendered');
        const actions = form.findAll((node) => node.type === 'button' && (
          node.props.type === 'submit' || node.props['data-testid'] === 'new-workspace-advanced'
        ));
        expect(actions.map((node) => node.props.type)).toEqual(['submit', 'button']);
      } finally {
        await act(async () => renderer.unmount());
      }
    });

    test('Create with the defaults sends a managed workspace with no data boundary', async () => {
      const renderer = await renderRoute(route);
      const body = await submitAndReadCreate(renderer);
      expect(body.name).toBe('Harbor Lantern');
      expect(body).not.toHaveProperty('data_boundary');
      expect(body).not.toHaveProperty('git');
      await act(async () => renderer.unmount());
    });

    test('Advanced opens and closes from the keyboard and the EU choice survives the close into the create', async () => {
      const renderer = await renderRoute(route);
      await pressEnterOnAdvanced(renderer);
      expect(advancedTrigger(renderer).props['aria-expanded']).toBe(true);
      const checkbox = euCheckbox(renderer);
      if (!checkbox) throw new Error('EU data boundary not under Advanced');
      await act(async () => checkbox.props.onCheckedChange(true));

      await pressEnterOnAdvanced(renderer);
      expect(advancedTrigger(renderer).props['aria-expanded']).toBe(false);
      expect(byTestId(renderer, 'create-eu-data-boundary')).toBeNull();

      await pressEnterOnAdvanced(renderer);
      expect(euCheckbox(renderer)?.props.checked).toBe(true);

      const body = await submitAndReadCreate(renderer);
      expect(body.data_boundary).toBe('eu');
      await act(async () => renderer.unmount());
    });

    test('a failed create shows a muted Try again in its alert that resends the failed request with its idempotency key', async () => {
      createFailure = Response.json({ error: 'Bad Gateway' }, { status: 502 });
      const renderer = await renderRoute(route);
      try {
        const failed = await submitAndReadCreate(renderer);
        expect(failed.idempotency_key).toEqual(expect.any(String));

        // Try again resends the attempt that failed, not what the field holds now.
        await act(async () => {
          renderer.root.findByProps({ id: 'workspace-name' }).props.onChange({ target: { value: 'Harbor Lantern Two' } });
        });
        const retry = alertShowing(renderer, 'Bad Gateway').findByType(Button);
        expect(retry.props).toMatchObject({ type: 'button', variant: 'ghost' });
        expect(retry.props.className).toBe('text-muted-foreground hover:text-foreground');
        const button = retry.findByType('button');
        expect(button.props.disabled).toBeFalsy();
        await act(async () => button.props.onClick({ preventDefault: () => {} }));
        await settle();
        expect(createBodies()).toEqual([failed, failed]);
      } finally {
        await act(async () => renderer.unmount());
      }
    });

    test('a create that no retry can fix shows its reason with no Try again', async () => {
      createFailure = Response.json({ error: 'Managed git is not configured on this server' }, { status: 503 });
      const renderer = await renderRoute(route);
      try {
        await submitAndReadCreate(renderer);
        const alert = alertShowing(renderer, "Managed git isn't set up on this server.");
        expect(alert.findAllByType('button')).toHaveLength(0);
      } finally {
        await act(async () => renderer.unmount());
      }
    });
  });
}
