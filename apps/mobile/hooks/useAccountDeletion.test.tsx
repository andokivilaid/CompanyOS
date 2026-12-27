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
mock.module('@kortix/sdk', () => ({
  cancelAccountDeletion: async () => ({}),
  deleteAccountImmediately: async () => ({ success: true }),
  getAccountDeletionStatus: async () => ({}),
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

const { useDeleteAccountImmediately } = await import('./useAccountDeletion');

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
