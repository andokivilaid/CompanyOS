/**
 * The error reporting of this build, as `app/_layout.tsx` imports it: a render
 * error, which React Native's global handler never sees, reports from the
 * error screen.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false });
mock.module('react-native', () => ({ Platform: { OS: 'ios', Version: '18.0' } }));
mock.module('expo-constants', () => ({ default: { expoConfig: { version: '1.6.129' } } }));
mock.module('@/api/config', () => ({ API_URL: 'https://api.kortix.com/v1' }));
mock.module('@/components/kortix/ErrorBoundary', () => ({
  ErrorBoundary: ({ error }: { error: Error }) =>
    React.createElement('screen', null, error.message),
}));

const requests: { url: string; body: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: String(init?.body) });
    return Response.json({});
  },
  { preconnect: realFetch.preconnect }
);
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { ErrorBoundary } = await import('./boundary');

test('the error screen shows a render error and reports it once to the EU endpoint', async () => {
  const props = { error: new Error('Rendered fewer hooks than expected'), retry: async () => {} };
  let screen: ReturnType<typeof create> | undefined;
  await act(async () => void (screen = create(<ErrorBoundary {...props} />)));
  await act(async () => screen?.update(<ErrorBoundary {...props} />));

  expect(screen?.toJSON()).toMatchObject({ children: ['Rendered fewer hooks than expected'] });
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0].url).hostname).toEndWith('.eu-central-1a.betterstackdata.com');
  const event = JSON.parse(requests[0].body.split('\n')[2]);
  expect(event).toMatchObject({
    release: 'kortix-mobile@1.6.129',
    exception: {
      values: [{ value: 'Rendered fewer hooks than expected', mechanism: { type: 'render' } }],
    },
  });
});
