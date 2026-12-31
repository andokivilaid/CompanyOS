import { describe, expect, test } from 'bun:test';

import {
  beginAuthCallbackExchange,
  isAuthCallbackExchanging,
  waitForAuthCallbackExchange,
} from './oauth-callback-sync';

describe('oauth-callback-sync', () => {
  test('tracks in-flight exchanges and resolves waiters when finished', async () => {
    expect(isAuthCallbackExchanging()).toBe(false);
    await waitForAuthCallbackExchange();

    const end = beginAuthCallbackExchange();
    expect(isAuthCallbackExchanging()).toBe(true);

    let resolved = false;
    const waiter = waitForAuthCallbackExchange().then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    end();
    await waiter;
    expect(resolved).toBe(true);
    expect(isAuthCallbackExchanging()).toBe(false);
  });

  test('handles overlapping exchanges and idempotent end calls', async () => {
    const end1 = beginAuthCallbackExchange();
    const end2 = beginAuthCallbackExchange();

    let resolved = false;
    const waiter = waitForAuthCallbackExchange().then(() => {
      resolved = true;
    });

    end1();
    end1();
    await Promise.resolve();
    expect(isAuthCallbackExchanging()).toBe(true);
    expect(resolved).toBe(false);

    end2();
    await waiter;
    expect(isAuthCallbackExchanging()).toBe(false);
    expect(resolved).toBe(true);
  });
});
