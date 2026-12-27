import { describe, expect, test } from 'bun:test';
import { deadLetterCause } from './dead-letter-cause';

describe('deadLetterCause', () => {
  test('the messages that actually flooded prod are customer state', () => {
    // Verbatim from Better Stack, three days to 2026-09-10 — 3,113 of 3,238
    // dead letters, all cron triggers firing into accounts that cannot pay.
    for (const message of [
      'Out of credits. Top up to continue.',
      'Your team wallet is out of credits. Top up to keep your agents running.',
      'Model "codex/gpt-5.6-sol" is not available for this account',
      'Model "deepseek-v4-flash" is not available for this account',
      'workspace mode "read" requires restricted workspace artifacts',
    ]) {
      expect(deadLetterCause(message)).toBe('customer_state');
    }
  });

  test('a withdrawn agent grant at delivery is customer state', () => {
    // The agent gate's own copy (`agent-access.ts`), re-asked when a person's
    // queued prompt is delivered (`delivery-agent-grant.ts`).
    for (const message of [
      "You don't have access to the reviewer agent — pick one of: kortix.",
      "You don't have access to any agent in this project. Ask a manager to grant you one.",
    ]) {
      expect(deadLetterCause(message)).toBe('customer_state');
    }
  });

  test('a typed missing-session outcome is expected, not a platform fault', () => {
    expect(deadLetterCause('that session no longer exists', 'target-gone')).toBe('customer_state');
    expect(deadLetterCause('that session no longer exists')).toBe('platform');
    expect(deadLetterCause('that session no longer exists', 'no-session')).toBe('platform');
    expect(deadLetterCause('stale machine', 'stale-runtime')).toBe('platform');
    expect(deadLetterCause("the session’s machine could not be reached", 'unreachable')).toBe('platform');
  });

  test('a dropped delivery is still the platform, and still pages', () => {
    for (const message of [
      'delivery outcome: pending',
      'delivery outcome: no-session',
      'runtime unreachable after 3 attempts',
      'Unsupported command type: frobnicate',
    ]) {
      expect(deadLetterCause(message)).toBe('platform');
    }
  });

  test('an unrecognised or empty message stays an error', () => {
    // The safe direction: only a message we recognise is demoted.
    expect(deadLetterCause('something nobody has seen before')).toBe('platform');
    expect(deadLetterCause('')).toBe('platform');
    expect(deadLetterCause(null)).toBe('platform');
    expect(deadLetterCause(undefined)).toBe('platform');
  });
});
