import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const page = new Window({ url: 'https://app.example.test' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: page });
for (const key of ['document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'SVGElement', 'ShadowRoot', 'Event', 'MouseEvent', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (page as unknown as Record<string, unknown>)[key] });

const sdk = await import('@kortix/sdk');
const react = await import('@kortix/sdk/react');
const asked: unknown[][] = [];
let error: Error | null = null;
mock.module('@kortix/sdk/react', () => ({
  ...react,
  useArtifact: (...args: unknown[]) => (asked.push(args), { data: undefined, error, isError: !!error, isPending: !error, refetch: () => {} }),
}));
const { WorkPreview } = await import('./work-preview');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

test('an artifact is read at the version under review; one that cannot be opened says so and offers no retry', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const statuses: string[] = [];
  const draw = () =>
    act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost params={{ id: 'p1' }} pathname="/workspaces/p1/review">
            <QueryClientProvider client={new QueryClient()}>
              <WorkPreview projectId="p1" file={{ path: 'launch/index.html', ref: 'v2', artifact_id: 'art-1' }} onStatus={(status) => statuses.push(status)} />
            </QueryClientProvider>
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
  error = new sdk.ApiError('gone', { status: 404 });
  await draw();
  expect(asked[0]!.slice(0, 3)).toEqual(['p1', 'art-1', 'v2']);
  expect(host.textContent).toContain('It is private or no longer stored.');
  expect(host.textContent).not.toContain('Retry');
  expect(statuses.at(-1)).toBe('error');

  error = new sdk.ApiError('busy', { status: 503 });
  await draw();
  expect(host.textContent).toContain('Retry');
  await act(async () => root.unmount());
});
