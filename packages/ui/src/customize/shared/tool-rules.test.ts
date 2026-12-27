import { describe, expect, test } from 'bun:test';

import { ruleSummary, toolRule } from './tool-rules';

// A permission decision the agent page states in words: what pi does with
// `tool_permissions` (no rule = allow, a tool key wins over its capability,
// a capability key wins over `*`).
describe('toolRule', () => {
  test('a tool with no key of its own follows its capability before `*`', () => {
    const rules = { '*': 'allow' as const, edit: 'deny' as const, webfetch: 'ask' as const };
    expect(toolRule(rules, 'write')).toBe('deny');
    expect(toolRule(rules, 'image_gen')).toBe('deny');
    expect(toolRule(rules, 'scrape_webpage')).toBe('ask');
    expect(toolRule(rules, 'grep')).toBe('allow');
  });

  test("a tool's own key wins over its capability", () => {
    expect(toolRule({ edit: 'deny', write: 'ask' }, 'write')).toBe('ask');
  });
});

describe('ruleSummary (the Tool permissions card)', () => {
  const tools = ['bash', 'read', 'write', 'edit', 'scrape_webpage'];

  test('no rules: nothing asks, nothing is blocked', () => {
    expect(ruleSummary(undefined, tools)).toEqual({ asking: 0, blocked: [] });
    expect(ruleSummary('allow', tools)).toEqual({ asking: 0, blocked: [] });
    expect(ruleSummary({}, tools)).toEqual({ asking: 0, blocked: [] });
  });

  test('a command pattern that asks, a capability that asks and a blocked tool all count', () => {
    const rules = { bash: { '*': 'allow' as const, 'git push *': 'ask' as const, 'rm -rf *': 'deny' as const }, edit: 'deny' as const, webfetch: 'ask' as const };
    expect(ruleSummary(rules, tools)).toEqual({ asking: 2, blocked: ['edit', 'rm -rf *'] });
  });

  test('a default that blocks every tool is named', () => {
    expect(ruleSummary('deny', tools)).toEqual({ asking: 0, blocked: ['*'] });
    expect(ruleSummary({ '*': 'deny', read: 'allow' }, tools)).toEqual({ asking: 0, blocked: ['*'] });
  });

  test('a default that asks counts every tool it reaches', () => {
    expect(ruleSummary('ask', tools)).toEqual({ asking: 5, blocked: [] });
    expect(ruleSummary({ '*': 'ask', read: 'allow' }, tools).asking).toBe(4);
  });
});
