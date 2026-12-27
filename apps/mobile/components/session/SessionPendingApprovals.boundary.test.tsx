import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { useCloseThen } from '@/components/kortix/use-close-then';
import { mockGraph } from '@/lib/testing/mock-graph';
import { type SessionAudit, configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false });
type Props = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => (props: Props) => React.createElement(name, props, props.children);
const messages: string[] = [];
await mockGraph(
  ['components/session/SessionPendingApprovals.tsx', 'components/review/ReviewDetailSheet.tsx'],
  [
    '@kortix/sdk',
    '@kortix/sdk/react',
    '@tanstack/react-query',
    'zustand',
    'zustand/middleware',
    'components/review/ReviewDetailSheet',
    'components/session/SessionPendingApprovals',
    'lib/session/session-approvals',
    'lib/review/use-review',
    'lib/review/review-verdict',
    'lib/review/review-meta',
    'lib/review/review-optimistic',
    'lib/review/review-v2',
    'lib/session/connector-handoff',
  ],
  {
    'react-native': {
      View: host('view'),
      useWindowDimensions: () => ({ width: 400, height: 800 }),
    },
    nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
    'components/ui/button': { Button: host('button') },
    // ReviewDetailSheet asks before undoing a merge (#14605): this boundary never opens that dialog.
    'components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm() {}, dialog: null }) },
    'components/ui/text': { Text: host('text') },
    'components/kortix/sheet-parts': {
      SheetFooter: host('footer'),
      SheetScrollView: host('scroll'),
    },
    'components/kortix/sheet': {
      KortixBottomSheetModal: React.forwardRef<
        unknown,
        {
          children?: React.ReactNode;
          onDismiss?: () => void;
          footerComponent?: (props: object) => React.ReactNode;
        }
      >((props, ref) => {
        React.useImperativeHandle(ref, () => ({
          present() {},
          dismiss: () => {
            if (typeof props.onDismiss === 'function') props.onDismiss();
          },
        }));
        const footer =
          typeof props.footerComponent === 'function' ? props.footerComponent({}) : null;
        return React.createElement('sheet', null, props.children, footer);
      }),
      useCloseThen,
      useContentSheetBottomInset: () => 0,
      useSheetSurface: () => undefined,
    },
    'components/ui/alert-dialog': {
      AlertDialog: host('dialog'),
      AlertDialogContent: host('dialog-content'),
      AlertDialogHeader: host('dialog-header'),
      AlertDialogTitle: host('dialog-title'),
      AlertDialogDescription: host('dialog-description'),
      AlertDialogFooter: host('dialog-footer'),
      AlertDialogCancel: host('dialog-cancel'),
    },
    'components/kortix/toast-provider': {
      useToast: () => ({
        success: (message: string) => messages.push(message),
        error: (message: string) => messages.push(message),
      }),
    },
    'lib/haptics': { haptics: { tap() {}, success() {}, warning() {} } },
    'lib/projects/hooks': {
      useChangeRequestDiff: () => ({}),
      useChangeRequestMergePreview: () => ({}),
    },
    'lib/review/review-detail': { reviewDetailRows: () => [] },
  },
);

const action: SessionAudit['actions'][number] = {
  execution_id: 'exec-first',
  action: 'demo.noop',
  connector_id: null,
  status: 'pending_approval',
  risk: 'write',
  acted_by: null,
  acted_by_email: null,
  resolved_by: null,
  resolved_by_email: null,
  resolved_at: null,
  at: '2026-12-01T00:00:00Z',
  can_resolve: true,
  result_summary: {
    args_preview: { parameter: 'first harmless value' },
    args_preview_complete: true,
  },
};
let audit: SessionAudit;
const requests: Array<{ url: string; method: string; body: unknown }> = [];
let status = 200;
let finish: (() => void) | undefined;
let hold = false;
configureKortix({
  backendUrl: 'http://approval.test/v1',
  getToken: async () => 'synthetic-bearer',
  fetch: async (url, init) => {
    const method = init?.method ?? 'GET';
    requests.push({
      url: String(url),
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (method === 'POST' && hold)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return new Response(
      JSON.stringify(method === 'POST' ? (status === 200 ? {} : { error: 'Try again' }) : audit),
      {
        status: method === 'POST' ? status : 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  },
});
let Component: typeof import('./SessionPendingApprovals').SessionPendingApprovals;
beforeAll(async () => {
  Component = (await import('./SessionPendingApprovals')).SessionPendingApprovals;
});
let tree: ReactTestRenderer;
let client: QueryClient;
// Query notifications are batched on a timer; flush at that boundary, not a network delay.
async function flush() {
  await act(async () => {
    await Bun.sleep(10);
  });
}
async function mount() {
  requests.length = 0;
  messages.length = 0;
  status = 200;
  hold = false;
  finish = undefined;
  audit = { session_id: 'session-one', agent: null, count: 1, actions: [action] };
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <Component projectId="project-one" sessionId="session-one" />
      </QueryClientProvider>,
    );
  });
  await flush();
}
const text = (node: ReactTestInstance) =>
  node
    .findAll((child) => String(child.type) === 'text')
    .map((child) => child.props.children)
    .join('');
function button(root: ReactTestInstance, label: string) {
  const found = root
    .findAll((node) => String(node.type) === 'button')
    .find((node) => text(node) === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function press(node: ReactTestInstance) {
  await act(async () => {
    node.props.onPress();
  });
}
const posts = () => requests.filter((request) => request.method === 'POST');
afterEach(async () => {
  if (finish) finish();
  await act(async () => tree?.unmount());
  client?.clear();
  focusManager.setFocused(undefined);
});

for (const [label, decision] of [
  ['Approve', 'approve'],
  ['Deny', 'deny'],
]) {
  test(`${label} crosses the real SDK boundary exactly once and stays resolved before the audit catches up`, async () => {
    await mount();
    expect(requests.find((request) => request.url.includes('/audit'))?.url).toBe(
      'http://approval.test/v1/workspaces/project-one/sessions/session-one/audit?limit=100&include_events=false',
    );
    await press(button(tree.root, '(Demo) Noop'));
    await press(button(tree.root.findByType('footer'), label));
    expect(posts()).toHaveLength(0);
    hold = true;
    const confirm = button(tree.root.findByType('dialog'), label);
    await act(async () => {
      confirm.props.onPress();
      confirm.props.onPress();
    });
    expect(posts()).toEqual([
      {
        url: 'http://approval.test/v1/workspaces/project-one/approvals/exec-first',
        method: 'POST',
        body: { decision },
      },
    ]);
    await act(async () => {
      finish?.();
    });
    await flush();
    // The audit still returns pending: the success receipt must win over that stale read.
    expect(
      tree.root
        .findAll((node) => String(node.type) === 'button')
        .filter((node) => text(node) === '(Demo) Noop'),
    ).toHaveLength(0);
    expect(messages).toHaveLength(1);
  });
}

test('a rejected submission can be explicitly retried, with no automatic second POST', async () => {
  await mount();
  status = 503;
  await press(button(tree.root, '(Demo) Noop'));
  await press(button(tree.root.findByType('footer'), 'Approve'));
  await press(button(tree.root.findByType('dialog'), 'Approve'));
  await flush();
  expect(posts()).toHaveLength(1);
  expect(messages).toHaveLength(1);
  status = 200;
  await press(button(tree.root, '(Demo) Noop'));
  await press(button(tree.root.findByType('footer'), 'Approve'));
  await press(button(tree.root.findByType('dialog'), 'Approve'));
  await flush();
  expect(posts()).toHaveLength(2);
});

test('a foreground return refreshes authority before offering a decision again', async () => {
  await mount();
  await press(button(tree.root, '(Demo) Noop'));
  audit = { ...audit, actions: [{ ...action, can_resolve: false, result_summary: null }] };
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await flush();
  expect(tree.root.findAllByType('footer')).toHaveLength(0);
  expect(posts()).toHaveLength(0);
});
