import { expect, mock, test } from 'bun:test';
import { sessionApprovals } from '@/lib/session/session-approvals';
import type { ReviewItem, SessionAudit } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const open = mock(() => {});
const host = (tag: string) => (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(tag, props, props.children);
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('react-native', () => ({ View: host('view') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/review/ReviewDetailSheet', () => ({
  ReviewDetailSheet: React.forwardRef<unknown, { item: ReviewItem | null }>(({ item }, ref) => {
    React.useImperativeHandle(ref, () => ({ open, close() {} }));
    return React.createElement('sheet', { item });
  }),
}));

const fixture: SessionAudit['actions'][number] = {
  execution_id: 'noop',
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
  result_summary: { args_preview: { parameter: 'harmless fixture' } },
};
const audit: SessionAudit = {
  session_id: 'session-one',
  agent: null,
  count: 1,
  actions: [fixture],
};
let response = audit;
let failed = false;
const read = mock(async () => {
  if (failed) throw new Error('offline');
  return response;
});
mock.module('@kortix/sdk/react', () => ({
  qk: {
    project: {
      sessionAuditWatermark: (project: string, session: string) => ['watermark', project, session],
    },
  },
  readSessionAudit: read,
}));
mock.module('@/lib/review/use-review', () => ({
  reviewKeys: { verdict: (project: string) => ['verdict', project] },
}));
const { SessionPendingApprovals } = await import('./SessionPendingApprovals');

test('matches the web pending projection and fails closed on authority or session mismatch', () => {
  const rows = sessionApprovals(
    {
      ...audit,
      actions: [
        fixture,
        { ...fixture, execution_id: 'restricted', can_resolve: undefined },
        { ...fixture, status: 'expired' },
        { ...fixture, resolved_at: fixture.at },
      ],
    },
    'project',
    'session-one',
  );
  expect(rows.map((item) => [item.id, item.status])).toEqual([
    ['call:noop', 'needs_you'],
    ['call:restricted', 'waiting'],
  ]);
  expect(rows[1]).toMatchObject({ detail: { actions: [{ canResolve: false, argsPreview: [] }] } });
  expect(sessionApprovals(audit, 'project', 'session-two')).toEqual([]);
});

test('no transcript needed; a server update removes the open decision and failed reads offer retry', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let tree: ReactTestRenderer;
  const buttons = () => tree.root.findAll((node) => String(node.type) === 'button');
  const sheet = () => tree.root.findAll((node) => String(node.type) === 'sheet')[0];
  const waitUntil = async (ready: () => boolean) => {
    const deadline = performance.now() + 1_000;
    while (!ready() && performance.now() < deadline) {
      await act(async () => {
        await Bun.sleep(5);
      });
    }
  };
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <SessionPendingApprovals projectId="project" sessionId="session-one" />
      </QueryClientProvider>,
    );
  });
  await waitUntil(() => buttons().length === 1);
  expect(buttons()).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    buttons()[0].props.onPress();
  });
  expect(sheet().props.item.id).toBe('call:noop');
  response = { ...audit, actions: [] };
  await act(async () => {
    client.setQueryData(['watermark', 'project', 'session-one'], 1);
  });
  await waitUntil(() => sheet().props.item === null);
  expect(sheet().props.item).toBeNull();
  expect(buttons()).toHaveLength(0);
  failed = true;
  await act(async () => {
    await client.refetchQueries({ queryKey: ['mobile-session-approvals'] });
  });
  await waitUntil(() => buttons().length === 1);
  expect(buttons()).toHaveLength(1);
  failed = false;
  await act(async () => {
    buttons()[0].props.onPress();
  });
  await waitUntil(() => buttons().length === 0);
  expect(buttons()).toHaveLength(0);
  await act(async () => {
    tree.unmount();
  });
  client.clear();
});

test('switching threads does not reuse the previous approval and reconnect rereads the new thread', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { onlineManager } = await import('@tanstack/react-query');
  let tree: ReactTestRenderer;
  const render = (sessionId: string) => (
    <QueryClientProvider client={client}>
      <SessionPendingApprovals key={sessionId} projectId="project" sessionId={sessionId} />
    </QueryClientProvider>
  );
  const buttons = () => tree.root.findAll((node) => String(node.type) === 'button');
  response = audit;
  await act(async () => {
    tree = create(render('session-one'));
  });
  try {
    await act(async () => {
      await Bun.sleep(15);
    });
    expect(buttons()).toHaveLength(1);
    await act(async () => {
      onlineManager.setOnline(false);
      tree.update(render('session-two'));
    });
    expect(buttons()).toHaveLength(0);
    response = {
      ...audit,
      session_id: 'session-two',
      actions: [{ ...fixture, execution_id: 'other' }],
    };
    await act(async () => {
      onlineManager.setOnline(true);
      await Bun.sleep(25);
    });
    expect(buttons()).toHaveLength(1);
    await act(async () => {
      buttons()[0].props.onPress();
    });
    const selected = () =>
      tree.root.findAll((node) => String(node.type) === 'sheet')[0].props.item.id;
    expect(selected()).toBe('call:other');
  } finally {
    await act(async () => {
      tree.unmount();
    });
    client.clear();
    onlineManager.setOnline(true);
  }
});

test('multiple pending calls remain individually discoverable', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  response = {
    ...audit,
    actions: [fixture, { ...fixture, execution_id: 'second', action: 'demo.second' }],
  };
  let tree: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <SessionPendingApprovals projectId="project" sessionId="session-one" />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await Bun.sleep(10);
  });
  const buttons = () => tree.root.findAll((node) => String(node.type) === 'button');
  expect(buttons()).toHaveLength(3);
  expect(buttons()[0].props.disabled).toBe(true);
  await act(async () => {
    buttons()[2].props.onPress();
  });
  expect(buttons()[2].props.disabled).toBe(true);
  await act(async () => {
    buttons()[1].props.onPress();
  });
  const selected = () => tree.root.findAll((node) => String(node.type) === 'sheet')[0].props.item;
  expect(selected().id).toBe('call:second');
  await act(async () => tree.unmount());
  client.clear();
});
