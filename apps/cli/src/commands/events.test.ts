import { describe, expect, test } from 'bun:test';
import { catalogLines, outputTail, parseDurationMs } from './events.ts';

describe('kortix events watch helpers', () => {
  test('a duration is a whole number and one unit', () => {
    expect(parseDurationMs('90s')).toBe(90_000);
    expect(parseDurationMs('5m')).toBe(300_000);
    expect(parseDurationMs('2h')).toBe(7_200_000);
    expect(parseDurationMs('1d')).toBe(86_400_000);
    expect(parseDurationMs('250ms')).toBe(250);
    for (const bad of ['', '5', 'm5', '1.5h', '5 m', '-1m']) expect(parseDurationMs(bad)).toBeNull();
  });

  test('a command output keeps its last 8000 characters', () => {
    expect(outputTail('short')).toBe('short');
    const long = `${'a'.repeat(9_000)}END`;
    expect(outputTail(long)).toHaveLength(8_000);
    expect(outputTail(long).endsWith('END')).toBe(true);
  });
});

describe('kortix events catalog', () => {
  test('each source is a heading; each type shows its title and the data fields it declares', () => {
    const text = catalogLines([
      { kind: 'kortix', connector: null, title: 'Kortix', events: [{ type: 'change_request.merged', title: 'Change request merged', description: '', subject: 'cr:<number>', data: { number: { type: 'number', description: '' } } }] },
      { kind: 'app', connector: 'crm', title: 'CRM', events: [{ type: 'connector.crm.item.created', title: 'Item created', description: '', subject: 'item:<id>', data: { name: { type: 'string', description: '' }, url: { type: 'string', description: '' } } }] },
    ]).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    expect(text).toContain('  Kortix\n');
    expect(text).toContain('change_request.merged  Change request merged data: number');
    expect(text).toContain('  CRM (app crm)\n');
    expect(text).toContain('connector.crm.item.created  Item created data: name, url');
  });
});
