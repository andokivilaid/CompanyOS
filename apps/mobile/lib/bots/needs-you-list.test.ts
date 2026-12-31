import { describe, expect, test } from 'bun:test';

import { needsYouTarget } from './bot-rows';
import { needsYouKindKey, needsYouMarkSlug, sortNeedsYou } from './needs-you-list';

describe('sortNeedsYou', () => {
  test('lists in web kind order and keeps the feed order inside a kind', () => {
    const items = [
      { id: 'g1', kind: 'goal' },
      { id: 'q1', kind: 'question' },
      { id: 'a1', kind: 'approval' },
      { id: 'q2', kind: 'question' },
      { id: 'p1', kind: 'permission' },
    ] as const;
    expect(sortNeedsYou(items).map((item) => item.id)).toEqual(['q1', 'q2', 'p1', 'a1', 'g1']);
  });

  test('puts a kind this build does not know last, and reads no list as empty', () => {
    const items = [{ id: 'x', kind: 'later_kind' as 'goal' }, { id: 'q', kind: 'question' as const }];
    expect(sortNeedsYou(items).map((item) => item.id)).toEqual(['q', 'x']);
    expect(sortNeedsYou(undefined)).toEqual([]);
  });
});

describe('needsYouMarkSlug', () => {
  const bots = [{ bot_id: 'researcher' }, { bot_id: 'kortix', builtin: true }];

  test('a Bot item wears its Bot mark, My Kortix its own', () => {
    expect(needsYouMarkSlug({ bot_id: 'researcher', agent_name: 'helper' }, bots)).toBe('researcher');
    expect(needsYouMarkSlug({ bot_id: 'kortix', agent_name: null }, bots)).toBe('mykortix');
    // A Bot the list does not hold yet keeps its slug.
    expect(needsYouMarkSlug({ bot_id: 'new-bot', agent_name: null }, bots)).toBe('new-bot');
  });

  test('else the asking agent, else the Kortix mark', () => {
    expect(needsYouMarkSlug({ bot_id: null, agent_name: 'helper' }, bots)).toBe('helper');
    expect(needsYouMarkSlug({ bot_id: null, agent_name: null }, bots)).toBe('mykortix');
  });
});

describe('needsYouKindKey', () => {
  test('names each kind, an unknown one as a question', () => {
    expect(needsYouKindKey('approval')).toBe('bots.needsYou.kind.approval');
    expect(needsYouKindKey('change_request')).toBe('bots.needsYou.kind.change_request');
    expect(needsYouKindKey('later_kind')).toBe('bots.needsYou.kind.question');
  });
});

describe('needsYouTarget', () => {
  test('a session link opens that session, decoded', () => {
    expect(needsYouTarget('/sessions/abc%2D1')).toEqual({ kind: 'session', sessionId: 'abc-1' });
  });

  test("a Bot link opens the Bot's current chat", () => {
    expect(needsYouTarget('/bot/researcher')).toEqual({ kind: 'bot', botId: 'researcher' });
  });

  test('a review link opens the Review page', () => {
    expect(needsYouTarget('/review?id=call%3A123')).toEqual({ kind: 'review' });
    expect(needsYouTarget('/review')).toEqual({ kind: 'review' });
  });

  test('a goal link opens the Goals page, decoded', () => {
    expect(needsYouTarget('/goals/g1')).toEqual({ kind: 'goal', goalId: 'g1' });
    expect(needsYouTarget('/goals/goal%2D1')).toEqual({ kind: 'goal', goalId: 'goal-1' });
  });

  test('a malformed or a foreign link opens nothing', () => {
    expect(needsYouTarget('/goals/%E0%A4%A')).toBeNull();
    expect(needsYouTarget('/sessions/%E0%A4%A')).toBeNull();
    expect(needsYouTarget('https://example.com/sessions/x')).toBeNull();
    expect(needsYouTarget('/reviewers')).toBeNull();
  });
});
