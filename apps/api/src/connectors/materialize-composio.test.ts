import { expect, test } from 'bun:test';
import { extractConnectors } from '../projects/connectors';
import { connectorConfig } from './materialize';

test('connectorConfig persists the Composio toolkit used by connect and execution', () => {
  const loaded = extractConnectors({
    path: 'kortix.yaml',
    raw: {
      connectors: [
        {
          slug: 'search',
          provider: 'composio',
          app: 'composio_search',
          auth: { type: 'none' },
        },
      ],
    },
  });

  expect(loaded.errors).toEqual([]);
  expect(loaded.specs).toHaveLength(1);
  expect(connectorConfig(loaded.specs[0]!)).toMatchObject({
    app: 'composio_search',
    account: 'search',
  });
});

test('connectorConfig persists the App an App connector runs on: the gateway and its events read it', () => {
  const loaded = extractConnectors({
    path: 'kortix.yaml',
    raw: { connectors: [{ slug: 'crm', provider: 'app', app: 'crm-connector' }] },
  });

  expect(loaded.errors).toEqual([]);
  expect(connectorConfig(loaded.specs[0]!)).toMatchObject({ app: 'crm-connector', auth: { type: 'none' } });
});
