import { expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToReadableStream } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const sdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdk,
  useFeatureFlag: (_id: string, key: string) => ({ enabled: key === 'kortix_v2_ux', isLoading: false }),
  useBots: () => ({ data: [{ bot_id: 'ledger', name: 'Ledger', status: 'idle', visibility: 'private' }] }),
  usePrefetchBot: () => () => {},
  useAllBotRuns: () => ({ data: [] }),
  useNeedsYou: () => ({ data: { items: [] } }),
}));
const loadChat = mock(() => ({
  BotLoadingShell: () => null,
  BotView: ({ projectId, botId }: { projectId: string; botId: string }) => <p>{`${projectId}:${botId}`}</p>,
}));
mock.module('./bot-view', loadChat);
const { BotsPage } = await import('./bots-page');

async function render(botId?: string) {
  const stream = await renderToReadableStream(
    <IntlTestProvider>
      <TestUiHost params={{ id: 'books' }}>
        <QueryClientProvider client={new QueryClient()}>
          <BotsPage projectId="books" botId={botId} />
        </QueryClientProvider>
      </TestUiHost>
    </IntlTestProvider>,
  );
  await stream.allReady;
  return new Response(stream).text();
}

test('the grid renders cards without loading chat; a direct link loads the selected agent', async () => {
  expect(await render()).toContain('Ledger');
  expect(loadChat).not.toHaveBeenCalled();
  expect(await render('ledger')).toContain('books:ledger');
  expect(loadChat).toHaveBeenCalledTimes(1);
});
