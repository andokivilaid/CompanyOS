import { describe, expect, test } from 'bun:test';

import type { AdminConnector, WorkspaceEventSource } from '@kortix/sdk';

import { connectorAppSlug, connectorEventSource } from './connector-events';

const sources: WorkspaceEventSource[] = [
  { kind: 'kortix', connector: null, title: 'Kortix', events: [] },
  { kind: 'channel', connector: 'phone', title: 'Phone', events: [] },
  { kind: 'app', connector: 'crm', title: 'CRM', events: [] },
];

describe('a connector reads its events from the catalog', () => {
  test('the source that names the connector; Kortix never counts as a connector', () => {
    expect(connectorEventSource(sources, { slug: 'crm' })?.title).toBe('CRM');
    expect(connectorEventSource(sources, { slug: 'phone' })?.kind).toBe('channel');
    expect(connectorEventSource(sources, { slug: 'linear' })).toBeNull();
    expect(connectorEventSource(undefined, { slug: 'crm' })).toBeNull();
  });

  test('an App connector names its App when the server sends it', () => {
    const base = { slug: 'crm', provider: 'app' } as unknown as AdminConnector;
    expect(connectorAppSlug({ ...base, app: 'crm-connector' } as AdminConnector)).toBe('crm-connector');
    expect(connectorAppSlug(base)).toBeNull();
  });
});
