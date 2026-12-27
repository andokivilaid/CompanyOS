import { describe, expect, test } from 'bun:test';

import type { WorkspaceEventSource } from '@kortix/sdk';

import { FALLBACK_EVENT_CATALOG, declaredDataFields, indexEventCatalog } from './event-catalog';
import { logVariables } from './trigger-composer-logic';
import { eventOrigin, knownEventTypes, recordedWhenListened, whenRows } from './when-field-logic';

const sources: WorkspaceEventSource[] = [
  {
    kind: 'kortix',
    connector: null,
    title: 'Kortix',
    events: [
      { type: 'change_request.merged', title: 'Change request merged', description: 'A change request merged.', subject: 'cr:<n>', data: { base_ref: { type: 'string', description: 'The branch it merged into' } } },
      { type: 'session.turn.completed', title: 'Turn completed', description: 'A turn ended.', subject: 'session:<id>', data: {}, recorded: 'when_listened' },
      { type: 'schedule.fired', title: 'Schedule fired', description: 'A schedule fired.', subject: '<trigger>', data: {} },
    ],
  },
  {
    kind: 'channel',
    connector: 'phone',
    title: 'Phone',
    events: [{ type: 'phone.call.incoming', title: 'Incoming call', description: 'A call came in.', subject: 'phone:<n>', data: { from: { type: 'string', description: 'The caller number' } } }],
  },
  {
    kind: 'app',
    connector: 'crm',
    title: 'CRM',
    events: [
      { type: 'connector.crm.deal.won', title: 'Deal won', description: 'A deal closed won.', subject: 'deal:<id>', data: { amount: { type: 'number', description: 'Deal value' }, owner: { type: 'string', description: 'Who owns it' } } },
      { type: 'connector.crm.deal.lost', title: 'Deal lost', description: 'A deal closed lost.', subject: 'deal:<id>', data: { reason: { type: 'string', description: 'Why it was lost' } } },
    ],
  },
];
const catalog = indexEventCatalog(sources);

describe('the event catalog by type', () => {
  test('every source declares its types; a channel or App connector is a connector named by its slug', () => {
    expect(catalog.get('connector.crm.deal.won')?.source.title).toBe('CRM');
    expect(eventOrigin('connector.crm.deal.won', catalog)).toEqual({ origin: 'connector', slug: 'crm' });
    expect(eventOrigin('phone.call.incoming', catalog)).toEqual({ origin: 'connector', slug: 'phone' });
    expect(eventOrigin('change_request.merged', catalog).origin).toBe('kortix');
    expect(eventOrigin('schedule.fired', catalog).origin).toBe('clock');
  });

  test('while the catalog loads, Kortix\'s static list stands in', () => {
    expect(indexEventCatalog(undefined)).toEqual(FALLBACK_EVENT_CATALOG);
    expect(FALLBACK_EVENT_CATALOG.has('change_request.merged')).toBe(true);
    expect(recordedWhenListened('session.turn.completed')).toBe(true);
  });

  test('the recording rule comes from the declaration', () => {
    expect(recordedWhenListened('session.turn.completed', catalog)).toBe(true);
    expect(recordedWhenListened('connector.crm.deal.won', catalog)).toBe(false);
  });
});

describe('the When field offers every source\'s events after the seen ones', () => {
  test('seen types first, then every declared type; the emitters a schedule or webhook row creates stay out', () => {
    const known = knownEventTypes([], catalog);
    expect(known).not.toContain('schedule.fired');
    const rows = whenRows({
      query: '',
      seen: [{ type: 'lead.created', count: 3, last_at: '2026-12-01T00:00:00Z' }],
      known,
      connectorApps: [],
      kinds: ['log'],
    });
    expect(rows.map((row) => row.key)).toEqual([
      'event:lead.created',
      'event:change_request.merged',
      'event:session.turn.completed',
      'event:phone.call.incoming',
      'event:connector.crm.deal.won',
      'event:connector.crm.deal.lost',
    ]);
  });
});

describe('the prompt offers the declared data fields before any such event happened', () => {
  test('one type reads its own fields; a glob reads every type it matches', () => {
    expect(Object.keys(declaredDataFields(catalog, ['connector.crm.deal.won']))).toEqual(['amount', 'owner']);
    expect(Object.keys(declaredDataFields(catalog, ['connector.crm.*']))).toEqual(['amount', 'owner', 'reason']);
    expect(declaredDataFields(catalog, ['lead.*'])).toEqual({});
  });

  test('the chips carry the declared description; a sample adds its value and its other fields', () => {
    const declared = declaredDataFields(catalog, ['connector.crm.deal.won']);
    const chips = logVariables(null, declared);
    expect(chips.map((chip) => chip.field)).toEqual(['type', 'subject', 'data.amount', 'data.owner']);
    expect(chips[2]).toMatchObject({ token: '{{ event.data.amount }}', description: 'Deal value', example: null });
    const withSample = logVariables({ type: 'connector.crm.deal.won', subject: 'deal:1', data: { amount: 300, stage: 'won' } }, declared);
    expect(withSample.map((chip) => chip.field)).toEqual(['type', 'subject', 'data.amount', 'data.owner', 'data.stage']);
    expect(withSample[2]?.example).toBe('300');
  });
});
