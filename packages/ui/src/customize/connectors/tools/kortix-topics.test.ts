import { describe, expect, test } from 'bun:test';
import type { ConnectorAction } from '@kortix/sdk';

import { groupByKortixTopic, kortixTopicOf } from './kortix-topics';

const op = (path: string, risk: ConnectorAction['risk'] = 'write'): ConnectorAction => ({
  path,
  name: path,
  description: path,
  risk,
  inputSchema: null,
});

describe('kortixTopicOf', () => {
  test('an operation belongs to the topic of its area', () => {
    expect(kortixTopicOf('secrets.create')).toBe('secrets');
    expect(kortixTopicOf('keys.create')).toBe('secrets');
    expect(kortixTopicOf('iam.assignments.create')).toBe('people');
    expect(kortixTopicOf('trigger_runs.list')).toBe('automations');
  });
  test('an area no topic names is Other, never dropped', () => {
    expect(kortixTopicOf('brand_new_area.list')).toBe('other');
  });
});

describe('groupByKortixTopic', () => {
  test('topics in their fixed order, reads first inside one, empty topics left out', () => {
    const groups = groupByKortixTopic([op('secrets.create'), op('sessions.list', 'read'), op('secrets.list', 'read'), op('zzz.x')]);
    expect(groups.map((g) => g.key)).toEqual(['sessions', 'secrets', 'other']);
    expect(groups[1]!.actions.map((a) => a.path)).toEqual(['secrets.list', 'secrets.create']);
  });
});
