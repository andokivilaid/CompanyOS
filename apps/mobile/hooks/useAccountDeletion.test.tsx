import { expect, mock, test } from 'bun:test';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// react-test-renderer ships no types.
const { act, create } = require('react-test-renderer') as {
  act: (fn: () => Promise<void> | void) => Promise<void>;
  create: (element: React.ReactElement) => { unmount: () => void };
};

let clipRemovals = 0;
let signOuts = 0;
let deletionStatusImpl: () => Promise<unknown> = async () => ({});
mock.module('@kortix/sdk', () => ({
  cancelAccountDeletion: async () => ({}),
  deleteAccountImmediately: async () => ({ success: true }),
  getAccountDeletionStatus: () => deletionStatusImpl(),
  requestAccountDeletion: async () => ({}),
}));
mock.module('@/api/supabase', () => ({ supabase: { auth: {} } }));
mock.module('@/lib/auth/session-expiry-monitor', () => ({ sessionExpiry: { disarm: () => {} } }));
mock.module('@/lib/auth/sign-out', () => ({
  signOutThisDevice: async () => {
    signOuts += 1;
    return null;
  },
}));
mock.module('@/lib/session/dictation-clips', () => ({
  removeAllClips: async () => {
    clipRemovals += 1;
  },
}));

const { useAccountDeletionStatus, useDeleteAccountImmediately } = await import('./useAccountDeletion');

test('deleting the account now also deletes every dictation clip kept on the phone', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let mutation: ReturnType<typeof useDeleteAccountImmediately> | undefined;
  function Probe() {
    mutation = useDeleteAccountImmediately();
    return null;
  }
  let tree: { unmount: () => void } | undefined;
  await act(async () => {
    tree = create(
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await mutation?.mutateAsync();
  });
  expect(signOuts).toBe(1);
  expect(clipRemovals).toBe(1);
  await act(async () => tree?.unmount());
});

test('immediate deletion awaits the supplied full signOut cleanup before resolving', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let fullSignOutFinished = false;
  let mutation: ReturnType<typeof useDeleteAccountImmediately> | undefined;
  function Probe() {
    mutation = useDeleteAccountImmediately({
      signOut: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        fullSignOutFinished = true;
      },
    });
    return null;
  }
  let tree: { unmount: () => void } | undefined;
  await act(async () => {
    tree = create(
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await mutation?.mutateAsync();
  });
  expect(fullSignOutFinished).toBe(true);
  await act(async () => tree?.unmount());
});

test('useAccountDeletionStatus surfaces network/5xx errors instead of returning false pending deletion', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  deletionStatusImpl = async () => {
    throw new Error('503 Service Unavailable');
  };
  let query: ReturnType<typeof useAccountDeletionStatus> | undefined;
  function Probe() {
    query = useAccountDeletionStatus();
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let tree: { unmount: () => void } | undefined;
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(query?.isError).toBe(true);
  expect(query?.data).toBeUndefined();
  await act(async () => tree?.unmount());
});
