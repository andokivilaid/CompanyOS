import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';

import { IntlTestProvider } from '../../../test-utils/intl';
import { TestUiHost } from '../../../test-utils/ui-host';
import { ProjectFilesProvider } from '../context';

type Shown = { title: string; options?: { actions?: { label: string; onClick: () => void }[] } };
const errors: Shown[] = [];
const toast = await import('../../../primitives/toast');
mock.module('../../../primitives/toast', () => ({
  ...toast,
  errorToast: (title: string, options?: Shown['options']) => void errors.push({ title, options }),
  successToast: () => undefined,
}));
const { useChangeRequestRecovery } = await import('./use-change-request-recovery');

// Fix conflicts again after a failure that does not say whether the prompt
// arrived sends the same attempt: the server queues one prompt per id, so the
// agent never resolves one conflict twice.
let promptStatus = 200;
const attempts: string[] = [];
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    if (!String(input).endsWith('/prompts')) return Response.json({ session_id: 'origin', runtime_status: 'stopped' });
    attempts.push(JSON.parse(String(init?.body)).client_message_id);
    return Response.json(promptStatus === 200 ? {} : { error: 'upstream timed out' }, { status: promptStatus });
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));
beforeEach(() => {
  attempts.length = 0;
  errors.length = 0;
});

const target = { crId: 'cr-1', number: 7, title: 'Synthetic', headRef: 'held:origin', baseRef: 'main', originSessionId: 'origin' };

test('a failed recovery offers Try again, which repeats the same attempt; the next recovery is a new one', async () => {
  let recovery: ReturnType<typeof useChangeRequestRecovery> | undefined;
  function Probe() {
    recovery = useChangeRequestRecovery();
    return null;
  }
  const client = new QueryClient();
  await act(async () => {
    create(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <TestUiHost>
            <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main' }}>
              <Probe />
            </ProjectFilesProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  });
  const start = () => act(async () => { await recovery?.startRecovery(target, { kind: 'merge_conflict', conflicts: [] }, undefined, true); });

  promptStatus = 500;
  await start();
  expect(errors.map((e) => [e.title, e.options?.actions?.[0]?.label])).toEqual([['Could not ask the agent to fix this change.', 'Try again']]);
  promptStatus = 200;
  await act(async () => {
    errors[0]?.options?.actions?.[0]?.onClick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toBe(attempts[0]);
  await start();
  expect(attempts[2]).not.toBe(attempts[0]);
  client.clear();
});
