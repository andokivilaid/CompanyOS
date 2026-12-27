import { expect, test } from 'bun:test';

import { terminalSessions } from './terminal-sessions';
import type { BotChatSessionRef } from './use-bot-browser';

test('working sessions come first, each part newest first, an undated one last', () => {
  const list: BotChatSessionRef[] = [
    { session_id: 'undated', created_at: '', status: 'done' },
    { session_id: 'old', created_at: '2026-01-01T00:00:00Z', status: 'done' },
    { session_id: 'busy', created_at: '2025-12-01T00:00:00Z', status: 'running' },
    { session_id: 'new', created_at: '2026-01-02T00:00:00Z', status: 'done' },
  ];
  expect(terminalSessions(list).map((session) => session.session_id)).toEqual(['busy', 'new', 'old', 'undated']);
});
