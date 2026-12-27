import { describe, expect, test } from 'bun:test';

import { botChatOpenMove, botIdForSession, botMarkSlug, botRowStatus, botSessionAsks, drawerBots, shouldMarkBotRead } from './bot-rows';

const bot = (over: Partial<Parameters<typeof botRowStatus>[0]> = {}) => ({
  bot_id: 'researcher',
  status: 'idle' as const,
  archived_at: null,
  ...over,
});

describe('botRowStatus', () => {
  test('the Needs-you feed count wins over the Bot list count and over working', () => {
    expect(botRowStatus(bot({ needs_you_count: 9, working_count: 1 }), { researcher: 2 })).toEqual({ kind: 'needs-you', count: 2 });
  });

  test('a feed that answered without the Bot means 0, so a running session shows the dot', () => {
    expect(botRowStatus(bot({ needs_you_count: 3, working_count: 1 }), {})).toEqual({ kind: 'working' });
  });

  test('before the feed answers, the Bot list count stands in', () => {
    expect(botRowStatus(bot({ needs_you_count: 3 }))).toEqual({ kind: 'needs-you', count: 3 });
  });

  test('status working alone shows the dot; idle shows nothing; archived shows nothing', () => {
    expect(botRowStatus(bot({ status: 'working' }), {})).toEqual({ kind: 'working' });
    expect(botRowStatus(bot(), {})).toBeNull();
    expect(botRowStatus(bot({ archived_at: '2026-12-01T00:00:00Z', needs_you_count: 4 }))).toBeNull();
  });
});

describe('drawerBots and botMarkSlug', () => {
  test('archived Bots leave the list and the API order stays', () => {
    const list = [{ bot_id: 'mykortix', archived_at: null }, { bot_id: 'old', archived_at: 'x' }, { bot_id: 'b', archived_at: null }];
    expect(drawerBots(list).map((b) => b.bot_id)).toEqual(['mykortix', 'b']);
    expect(drawerBots(undefined)).toEqual([]);
  });

  test('My Kortix wears its own mark whatever its id; another Bot its slug', () => {
    expect(botMarkSlug({ bot_id: 'anything', builtin: true })).toBe('mykortix');
    expect(botMarkSlug({ bot_id: 'researcher' })).toBe('researcher');
  });
});

describe('botSessionAsks', () => {
  const item = (over: Partial<{ bot_id: string | null; session_id: string | null; href: string; title: string }>) => ({
    bot_id: 'researcher',
    session_id: 's-work',
    href: '/sessions/s-work',
    title: 'Approve the deploy',
    ...over,
  });

  test('one row per session that answers, newest first; the chat, other Bots and non-session links stay out', () => {
    const rows = botSessionAsks(
      [
        item({}),
        item({ title: 'Older ask, same session' }),
        item({ session_id: 's-chat', href: '/bot/researcher', title: 'Asked in the chat' }),
        item({ session_id: 's-call', href: '/review?id=call%3A1', title: 'A connector call' }),
        item({ session_id: null, href: '/goals/g1', title: 'A goal' }),
        item({ bot_id: 'other', session_id: 's-x', href: '/sessions/s-x' }),
        item({ session_id: 's-two', href: '/sessions/s-two', title: 'Which branch?' }),
      ],
      'researcher'
    );
    expect(rows).toEqual([
      { sessionId: 's-work', title: 'Approve the deploy' },
      { sessionId: 's-two', title: 'Which branch?' },
    ]);
  });

  test('a sub-agent ask opens the session that answers it (the href), not the one that asked', () => {
    expect(botSessionAsks([item({ session_id: 's-child', href: '/sessions/s-root%3A1' })], 'researcher')).toEqual([
      { sessionId: 's-root:1', title: 'Approve the deploy' },
    ]);
  });

  test('a session the drawer already lists under Needs you is not repeated', () => {
    expect(botSessionAsks([item({ session_id: 's-child', href: '/sessions/s-work' })], 'researcher', new Set(['s-work']))).toEqual([]);
    expect(botSessionAsks(undefined, 'researcher')).toEqual([]);
  });
});

describe('botIdForSession', () => {
  const bots = [
    { bot_id: 'mykortix', chat_session_id: 's-mk' },
    { bot_id: 'researcher', chat_session_id: null },
    { bot_id: 'ledger' },
  ];

  test("the Bot list's chat session names the Bot, however the chat was opened", () => {
    expect(botIdForSession(bots, 's-mk')).toBe('mykortix');
    expect(botIdForSession(bots, 's-other')).toBeNull();
    expect(botIdForSession(bots, null)).toBeNull();
    expect(botIdForSession(undefined, 's-mk')).toBeNull();
  });

  test('a chat this screen opened counts until the list names it (a first chat, an older server)', () => {
    expect(botIdForSession(bots, 's-new', { 's-new': 'researcher' })).toBe('researcher');
    expect(botIdForSession(bots, 's-led', { 's-led': 'ledger' })).toBe('ledger');
    // The list wins: its chat session belongs to its Bot.
    expect(botIdForSession(bots, 's-mk', { 's-mk': 'researcher' })).toBe('mykortix');
    // A Bot no longer in the list names nothing.
    expect(botIdForSession(bots, 's-gone', { 's-gone': 'removed' })).toBeNull();
  });
});

describe('botChatOpenMove', () => {
  test('a rotated chat opens its new session; the chat on screen is not reopened', () => {
    expect(botChatOpenMove('s-gen2', 's-gen1')).toBe('open');
    expect(botChatOpenMove('s-gen2', null)).toBe('open');
    expect(botChatOpenMove('s-gen2', 's-gen2')).toBe('none');
  });
});

describe('shouldMarkBotRead', () => {
  test('marks an unread reply once while visible, never again for the same reply', () => {
    expect(shouldMarkBotRead({ visible: true, unread: true, markKey: 'b:t1', lastMarkedKey: null })).toBe(true);
    expect(shouldMarkBotRead({ visible: true, unread: true, markKey: 'b:t1', lastMarkedKey: 'b:t1' })).toBe(false);
    expect(shouldMarkBotRead({ visible: true, unread: true, markKey: 'b:t2', lastMarkedKey: 'b:t1' })).toBe(true);
    expect(shouldMarkBotRead({ visible: false, unread: true, markKey: 'b:t2', lastMarkedKey: null })).toBe(false);
    expect(shouldMarkBotRead({ visible: true, unread: false, markKey: 'b:t2', lastMarkedKey: null })).toBe(false);
  });
});
