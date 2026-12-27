import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider, defaultUiNavigation } from '@kortix/ui/providers/ui-provider';
import { createElement, forwardRef, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * A new person's first workspace (KRTX-5516): two questions
 * (`SignupQuestions`), and behind the first answer one create. The workspace
 * opens on its setup wizard once both are done; no Checkout opens here, the
 * wizard ends on it. The real form, create hook and SDK transport run; only
 * `fetch` answers, with synthetic values. The create's stream stops after its
 * `creating_repository` phase until the test lets it end, as a slow repository
 * create would.
 */

const requests: { method: string; path: string; body: string }[] = [];
/** Fail the create instead of streaming it. */
let createFails = false;
let finishCreate = () => {};
let createEnded = Promise.resolve();
const holdCreate = () => {
  createEnded = new Promise<void>((resolve) => (finishCreate = resolve));
};

function createStream(): Response {
  const encoder = new TextEncoder();
  const frame = (data: unknown) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(frame({ type: 'phase', phase: 'validating' }));
        controller.enqueue(frame({ type: 'phase', phase: 'creating_repository', account_id: 'acct-new', project_id: 'proj-new' }));
        await createEnded;
        controller.enqueue(frame({ type: 'done', project: { project_id: 'proj-new', account_id: 'acct-new' } }));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

configureKortix({
  backendUrl: 'https://create-form.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, body: String(init?.body ?? '') });
    if (url.pathname === '/v1/workspaces/git/backend') return Response.json({ configured: true, operator: false });
    if (url.pathname === '/v1/workspaces' && method === 'POST') {
      return createFails ? Response.json({ error: 'GitHub unavailable' }, { status: 502 }) : createStream();
    }
    if (url.pathname === '/v1/workspaces/proj-new/onboarding') {
      return Response.json({ project_id: 'proj-new', account_id: 'acct-new', metadata: { onboarding: { use_case: 'sales' } } });
    }
    return Response.json({ error: 'Workspace not found' }, { status: 404 });
  },
});

const assigned: string[] = [];
const replaced: string[] = [];
const previousWindow = (globalThis as { window?: unknown }).window;
const ANSWERED = { heard_from: 'youtube', use_case: 'sales' };
const storage = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};
Object.assign(globalThis, {
  window: { location: { origin: 'https://app.example.test', assign: (url: string) => void assigned.push(url) }, localStorage },
});
afterAll(() => Object.assign(globalThis, { window: previousWindow }));

const router = { push: () => {}, replace: (url: string) => void replaced.push(url), back: () => {}, prefetch: () => {} };
mock.module('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/workspaces',
}));
const tracked: unknown[] = [];
const realTrack = await import('@/lib/track');
mock.module('@/lib/track', () => ({ ...realTrack, track: (event: string, properties: unknown) => void tracked.push([event, properties]) }));
const realConfig = await import('@/lib/config');
mock.module('@/lib/config', () => ({ ...realConfig, isBillingEnabled: () => true, isAccountCreationRestricted: () => false }));
/** The signed-in person's Supabase profile fields; a test sets a name to see the default workspace name. */
let userMetadata: Record<string, unknown> = {};
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'pr-demo@example.test', user_metadata: userMetadata }, isLoading: false, signOut: async () => {} }),
}));
/** The person's arm of the `signup-chat` experiment; `undefined` while it is decided. */
let arm: 'chat' | null | undefined = null;
const armReads: boolean[] = [];
const realExperiments = await import('@/lib/analytics/experiments');
mock.module('@/lib/analytics/experiments', () => ({
  ...realExperiments,
  useExperimentVariant: (_key: string, { enabled }: { enabled: boolean }) => {
    armReads.push(enabled);
    return enabled ? { variant: arm ?? null, deciding: arm === undefined } : { variant: null, deciding: false };
  },
}));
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
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({ useAdminRole: () => ({ data: null }) }));

// motion/react with no DOM: the same tag, animation-only props stripped.
const MOTION_ONLY_PROPS = new Set(['initial', 'animate', 'exit', 'transition', 'variants', 'layout']);
const motionComponents = new Proxy(
  {},
  {
    get: (_target, tag: string) =>
      forwardRef(function MotionStub(motionProps: Record<string, unknown>, ref) {
        const domProps = Object.fromEntries(Object.entries(motionProps).filter(([key]) => !MOTION_ONLY_PROPS.has(key)));
        return createElement(tag, { ...domProps, ref });
      }),
  },
);
const realMotion = await import('motion/react');
mock.module('motion/react', () => ({
  ...realMotion,
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  m: motionComponents,
  useReducedMotion: () => true,
}));

// The setup screen is a portal dialog; the test renderer has no DOM for it.
const realDialog = await import('@kortix/ui/dialog');
mock.module('@kortix/ui/dialog', () => ({
  ...realDialog,
  Dialog: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogPortal: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { useSignupChatStore } = await import('../signup-chat/signup-chat-store');
const { WorkspaceCreateForm } = await import('./workspace-create-form');

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountFirst(): Promise<ReactTestRenderer | undefined> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          <WorkspaceCreateForm firstWorkspace />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return renderer;
}

const button = (renderer: ReactTestRenderer, name: string) =>
  renderer.root.find((node) => node.type === 'button' && node.findAll((part) => part.children.join('') === name).length > 0);
const press = async (renderer: ReactTestRenderer, name: string) => {
  await act(async () => button(renderer, name).props.onClick());
  await settle();
};
const heading = (renderer: ReactTestRenderer) => renderer.root.findByType('h1').children.join('');
const creates = () => requests.filter((request) => request.method === 'POST' && request.path === '/v1/workspaces');
const bar = (renderer: ReactTestRenderer) => renderer.root.findByType('nav').props['aria-label'];

beforeEach(() => {
  storage.clear();
  requests.length = assigned.length = replaced.length = tracked.length = 0;
  createFails = false;
  createEnded = Promise.resolve();
  userMetadata = {};
  arm = null;
  armReads.length = 0;
  useSignupChatStore.getState().stop();
});

test('nothing is created until the first answer; the workspace then opens once both questions are done', async () => {
  const renderer = (await mountFirst())!;
  expect(heading(renderer)).toBe('How did you hear about Kortix?');
  // This question, then the wizard's four steps with no chat app named on /signup.
  expect(bar(renderer)).toBe('Step 1 of 5');
  expect(creates()).toEqual([]);

  await press(renderer, 'YouTube');
  // The create has run and ended behind the second question: the person stays on it.
  expect(creates()).toHaveLength(1);
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  expect(bar(renderer)).toBe('Step 2 of 5');
  expect(replaced).toEqual([]);

  await press(renderer, 'Sales');
  expect(creates()).toHaveLength(1);
  // The use case is on the workspace before it opens, so its setup does not ask again.
  const profile = requests.find((request) => request.path === '/v1/workspaces/proj-new/onboarding');
  expect(JSON.parse(profile?.body ?? '{}')).toEqual({ profile: { use_case: 'sales' } });
  expect(replaced).toEqual(['/workspaces/proj-new']);
  // No Checkout before the setup: no trial call, no navigation away.
  expect(requests.some((request) => request.path.endsWith('/trial'))).toBe(false);
  expect(assigned).toEqual([]);
  expect(tracked).toEqual([
    ['signup_question_answered', { question: 'heard_from', answer: 'youtube' }],
    ['signup_question_answered', { question: 'use_case', answer: 'sales' }],
  ]);
  await act(async () => renderer.unmount());
});

test('questions done before the create ends: the person waits on the create, and it opens by itself', async () => {
  holdCreate();
  const renderer = (await mountFirst())!;
  await press(renderer, 'Skip for now');
  await press(renderer, 'Skip for now');
  expect(creates()).toHaveLength(1);
  expect(replaced).toEqual([]);
  // The same screen waits, with the server's steps: no form, no page between.
  expect(heading(renderer)).toBe('Creating your workspace');
  expect(bar(renderer)).toBe('Step 3 of 5');
  const progress = renderer.root.findByProps({ role: 'status' });
  const running = progress.findByProps({ 'aria-current': 'step' });
  expect(running.findAllByType('span').at(-1)?.children.join('')).toBe('Creating repository');
  finishCreate();
  await settle();
  expect(replaced).toEqual(['/workspaces/proj-new']);
  // Nothing to save, and the wizard starts past the question: skipped is not asked twice.
  expect(requests.some((request) => request.path.endsWith('/onboarding'))).toBe(false);
  // The step and its bar are kept, for the screen that stands until the wizard is up.
  expect(JSON.parse(storage.get('kortix:onboarding-draft:proj-new')!)).toEqual({
    step: 'apps',
    bar: { current: 2, total: 5, asked: 1, signOut: true },
  });
  expect(heading(renderer)).toBe('Creating your workspace');
  await act(async () => renderer.unmount());
});

test('a reload on the second question asks only that one and repeats the same create', async () => {
  holdCreate();
  let renderer = (await mountFirst())!;
  await press(renderer, 'YouTube');
  await act(async () => renderer.unmount());
  renderer = (await mountFirst())!;
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  expect(creates()).toHaveLength(2);
  const keys = creates().map((request) => JSON.parse(request.body).idempotency_key);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  finishCreate();
  await settle();
  await act(async () => renderer.unmount());
});

test('a failed create shows the form with its error after the questions, never a second automatic create', async () => {
  createFails = true;
  const renderer = (await mountFirst())!;
  await press(renderer, 'YouTube');
  expect(heading(renderer)).toBe('What will you use Kortix for?');
  await press(renderer, 'Sales');
  expect(renderer.root.findAll((node) => node.props['data-testid'] === 'workspace-create-form')).not.toEqual([]);
  expect(renderer.root.findAll((node) => node.props.role === 'alert')).not.toEqual([]);
  expect(creates()).toHaveLength(1);
  expect(replaced).toEqual([]);
  await act(async () => renderer.unmount());
});

test.each([
  [{ full_name: 'Ada Lovelace' }, 'Ada workspace'],
  // No profile name: the neutral default, never a part of the email.
  [{}, 'My workspace'],
])('the first workspace is named after its owner (KRTX-5734): %p', async (metadata, name) => {
  userMetadata = metadata;
  storage.set('kortix:signup-answers', JSON.stringify(ANSWERED));
  const renderer = (await mountFirst())!;
  expect(JSON.parse(creates()[0]?.body ?? '{}').name).toBe(name);
  await act(async () => renderer.unmount());
});

test('while the arm is decided no question shows, so control never flashes before the chat', async () => {
  arm = undefined;
  const renderer = (await mountFirst())!;
  expect(renderer.root.findAllByType('h1')).toEqual([]);
  expect(creates()).toEqual([]);
  await act(async () => renderer.unmount());
});

test('the chat arm: no questions here, one create behind the first chat answer, and the workspace opens under the chat', async () => {
  arm = 'chat';
  const renderer = (await mountFirst())!;
  const chat = useSignupChatStore.getState;
  expect(chat().userId).toBe('user-1');
  expect(renderer.root.findAllByType('h1')).toEqual([]);
  expect(creates()).toEqual([]);
  await act(async () => chat().answer('work', { useCase: 'sales', label: 'Sales' }));
  await settle();
  expect(creates()).toHaveLength(1);
  expect(chat()).toMatchObject({ projectId: 'proj-new', accountId: 'acct-new' });
  expect(replaced).toEqual(['/workspaces/proj-new']);
  await act(async () => renderer.unmount());

  // A reload with the workspace there creates no second one, and reads no arm again.
  armReads.length = 0;
  const again = (await mountFirst())!;
  expect(creates()).toHaveLength(1);
  expect(armReads).not.toContain(true);
  await act(async () => again.unmount());
});

test('the chat arm: a failed create is the chat\'s to show, with its retry', async () => {
  arm = 'chat';
  createFails = true;
  const renderer = (await mountFirst())!;
  await act(async () => useSignupChatStore.getState().answer('work', { useCase: 'sales', label: 'Sales' }));
  await settle();
  const problem = useSignupChatStore.getState().createProblem;
  expect(problem?.message).toBeTruthy();
  expect(problem?.retry).toBeFunction();
  createFails = false;
  await act(async () => problem!.retry!());
  await settle();
  expect(useSignupChatStore.getState()).toMatchObject({ createProblem: null, projectId: 'proj-new' });
  await act(async () => renderer.unmount());
});
