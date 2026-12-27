/**
 * What the connect sheet reports after the browser closes: the agent's link
 * answers for its own sign-in. An older sign-in the connector already holds
 * says nothing about this one, so a cancelled sign-in never reads "connected".
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
// The real close-then slot, re-exported by the sheet module this mocks.
import { useCloseThen } from '@/components/kortix/use-close-then';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let linkConnected = false;
let browserResult: { type: string; url?: string } = { type: 'cancel' };
let dismissSheet: () => Promise<void> = async () => {};
let pressContinue: () => void = () => {};
const toasts: string[] = [];
const connects: unknown[][] = [];
const finalizes: unknown[][] = [];
const pages: string[] = [];
const HOSTED = { connectUrl: 'https://provider.example.test/authorize', connectionId: 'connection' };
let started: { connectUrl?: string; connectionId?: string; needsCredential?: boolean } = HOSTED;
const toast = { success: (text: string) => toasts.push(`success: ${text}`), error: (text: string) => toasts.push(`error: ${text}`) };

mock.module('expo-web-browser', () => ({ openAuthSessionAsync: async () => browserResult }));
mock.module('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: () => {} }) }));
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({ ...sdk, finalizeConnectorSetupLink: async () => ({ connected: linkConnected }) }));
mock.module('@/api/config', () => ({ API_URL: 'https://api.example.test' }));
mock.module('@/lib/kortix-web', () => ({ KORTIX_WEB_URL: 'https://kortix.example.test' }));
mock.module('@/components/kortix/sheet', () => ({
  Sheet: ({ onDismiss, children }: { onDismiss: () => Promise<void>; children: React.ReactNode }) => {
    dismissSheet = onDismiss;
    return children;
  },
  useCloseThen,
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => toast }));
mock.module('@/lib/projects/hooks', () => ({ projectKeys: { connectors: () => ['connectors'] } }));
mock.module('@/lib/projects/projects-client', () => ({
  connectorConnect: async (...args: unknown[]) => {
    connects.push(args);
    return started;
  },
  connectorFinalize: async (...args: unknown[]) => {
    finalizes.push(args);
    return { connected: true };
  },
  // The connector holds a credential from an earlier sign-in.
  listConnectors: async () => ({ connectors: [{ slug: 'x', secretSet: true }] }),
}));
mock.module('@/lib/utils/open-browser', () => ({ openBrowserUntilClosed: async (url: string) => void pages.push(url) }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => {} } }));
mock.module('@/lib/icons', () => ({ ArrowUpRightIcon: () => null }));
mock.module('@/components/ui/button', () => ({ Button: () => null }));
mock.module('@/components/ui/icon', () => ({ Icon: () => null }));
mock.module('@/components/ui/text', () => ({ Text: () => null }));
mock.module('react-native', () => ({ View: () => null }));
mock.module('./connector-handshake', () => ({
  HandoffSheetBody: ({ onContinue }: { onContinue: () => void }) => {
    pressContinue = onContinue;
    return null;
  },
}));

let ConnectorAuthSheet: typeof import('./ConnectorAuthSheet').ConnectorAuthSheet;
beforeAll(async () => {
  ({ ConnectorAuthSheet } = await import('./ConnectorAuthSheet'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  toasts.length = 0;
  connects.length = 0;
  finalizes.length = 0;
  pages.length = 0;
  started = HOSTED;
});

/** Continue on the sheet, one trip to the browser, back in the app. */
async function connect(card = false) {
  const settled: boolean[] = [];
  act(() => {
    tree = create(
      <ConnectorAuthSheet
        request={{
          projectId: 'project', slug: 'x', label: 'X', logoUri: null,
          ...(card
            ? { owner: 'project' as const, sessionId: 'session' }
            : { fallbackConnectUrl: 'https://kortix.example.test/connect/ksl_synthetic' }),
          onSettled: (connected) => settled.push(connected),
        }}
      />,
    );
  });
  await act(async () => {
    pressContinue();
    await dismissSheet();
  });
  return { settled, toasts: [...toasts] };
}

test('a cancelled sign-in is not reported as connected by an older one', async () => {
  linkConnected = false;
  browserResult = { type: 'cancel' };
  expect(await connect()).toEqual({ settled: [false], toasts: ['error: X not connected'] });
});

test('a browser closed by hand after the sign-in landed is connected: the link says so', async () => {
  linkConnected = true;
  browserResult = { type: 'cancel' };
  expect(await connect()).toEqual({ settled: [true], toasts: ['success: X connected'] });
});

test('a return through the app link is confirmed by the project finalize', async () => {
  linkConnected = false;
  browserResult = { type: 'success', url: 'kortix://connectors/success' };
  expect(await connect()).toEqual({ settled: [true], toasts: ['success: X connected'] });
});

describe('a connect card the agent wrote, with no link', () => {
  test('names its owner and session, and a browser closed by hand asks about that exact account', async () => {
    browserResult = { type: 'cancel' };
    expect((await connect(true)).settled).toEqual([true]);
    expect(connects[0]![2]).toMatchObject({ owner: 'project', sessionId: 'session' });
    expect(finalizes).toEqual([['project', 'x', { owner: 'project', connectionId: 'connection' }]]);
    expect(pages).toEqual([]);
  });

  test('an app that takes a key opens its own page, and reads not connected', async () => {
    started = { needsCredential: true };
    expect((await connect(true)).settled).toEqual([false]);
    expect(pages).toEqual(['https://kortix.example.test/workspaces/project/settings/connectors/connected/x?add=1']);
    expect(finalizes).toEqual([]);
  });
});
