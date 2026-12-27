import { expect, test } from 'bun:test';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { qk, type FlatModel } from '@kortix/sdk/react';
import { IntlTestProvider } from '../../test-utils/intl';
import { TooltipProvider } from '../../primitives/tooltip';
import { SessionIdsProvider } from '../../providers/session-ids';
import { ModelSelector, type ModelSelectorProps } from './model-selector';
import { accountStateKeys } from '../../internal/billing/use-account-state';

const SYNTHETIC_MODEL: FlatModel = {
  providerID: 'kortix',
  providerName: 'Kortix',
  modelID: 'synthetic/model-one',
  modelName: 'Synthetic Model One',
};

function render(props: Partial<ModelSelectorProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(accountStateKeys.state(), {});
  return renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={() => {}}>
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ModelSelector models={[]} selectedModel={null} onSelect={() => {}} {...props} />
        </TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>,
  );
}

function renderInline(client: QueryClient, projectId: string | undefined, props: Partial<ModelSelectorProps>) {
  return renderToStaticMarkup(
    <SessionIdsProvider projectId={projectId}>
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ModelSelector appearance="inline" models={[]} selectedModel={null} onSelect={() => {}} {...props} />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>
    </SessionIdsProvider>,
  );
}

test('the model trigger distinguishes a pending catalog from an empty catalog', () => {
  const pending = render({ modelsLoading: true });
  expect(pending).not.toContain('No model');
  expect(pending).toContain('aria-label="Loading models"');
  expect(render({ modelsLoading: false })).toContain('No model');
});

// KRTX-5451: the list waited on the project row and the billing account
// state, which no model row reads, and spun over a catalog already loaded. The
// 2026-09-17 incident was the same outcome for a member whose secrets read was
// disabled. Whatever the other project reads are doing, a loaded catalog renders.
const OTHER_READS: Array<[string, (client: QueryClient) => void, string | undefined]> = [
  ['still fetching a first answer', () => {}, 'synthetic-project'],
  ['settled', (client) => {
    client.setQueryData(qk.project.summary('synthetic-project'), { project_id: 'synthetic-project' });
    client.setQueryData(accountStateKeys.state(), {});
  }, 'synthetic-project'],
  ['disabled (no project to read)', () => {}, undefined],
];

for (const [name, seed, projectId] of OTHER_READS) {
  test(`a loaded catalog renders while other project reads are ${name}`, () => {
    const client = new QueryClient();
    seed(client);
    const html = renderInline(client, projectId, { models: [SYNTHETIC_MODEL] });

    expect(html).not.toContain('aria-label="Loading models"');
    expect(html).toContain('title="synthetic/model-one"');
  });
}

test('a loaded catalog renders while offline pauses the other project reads', () => {
  onlineManager.setOnline(false);
  try {
    const html = renderInline(new QueryClient(), 'synthetic-project', { models: [SYNTHETIC_MODEL] });
    expect(html).not.toContain('aria-label="Loading models"');
    expect(html).toContain('title="synthetic/model-one"');
  } finally {
    onlineManager.setOnline(true);
  }
});

test('only the catalog itself holds the list in its loading state', () => {
  const html = renderInline(new QueryClient(), 'synthetic-project', { modelsLoading: true });
  expect(html).toContain('aria-label="Loading models"');
});

test('a failed catalog offers a retry instead of "No models available"', () => {
  const failed = render({ appearance: 'inline', onRetryModels: () => {} });
  expect(failed).toContain('Could not load models');
  expect(failed).toContain('Try again');
  expect(failed).not.toContain('No models available');

  expect(render({ appearance: 'inline' })).toContain('No models available');
});

test('a disabled chip picker renders a disabled trigger without a caret', () => {
  const html = render({
    disabled: true,
    models: [SYNTHETIC_MODEL],
    selectedModel: { providerID: 'kortix', modelID: 'synthetic/model-one' },
  });
  const trigger = html.match(/<button[^>]*disabled=""[^>]*>[\s\S]*?<\/button>/)?.[0];
  expect(trigger).toBeDefined();
  expect(trigger).toContain('Synthetic Model One');
  expect(trigger).not.toContain('<svg');
});
