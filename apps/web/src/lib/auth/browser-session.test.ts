import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  __resetBrowserSessionForTests,
  __setSessionFetchForTests,
  adoptBrowserSession,
  clearBrowserSession,
  getBrowserSession,
  noteClientSessionWrite,
  onBrowserAuthChange,
  SESSION_MIN_TTL_SECONDS,
  SessionUnavailableError,
  type BrowserAuthEvent,
  type BrowserSession,
} from './browser-session';

// The store runs only in a browser; a bare window object is enough here.
Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });

const nowSeconds = () => Math.floor(Date.now() / 1000);

function session(id: string, token: string, lifeSeconds = 3600): BrowserSession {
  return {
    access_token: token,
    token_type: 'bearer',
    expires_in: lifeSeconds,
    expires_at: nowSeconds() + lifeSeconds,
    user: { id, app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '' },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let fetches: boolean[] = [];
let events: Array<[BrowserAuthEvent, string | null]> = [];

beforeEach(() => {
  __resetBrowserSessionForTests();
  fetches = [];
  events = [];
  onBrowserAuthChange((event, next) => {
    events.push([event, next?.access_token ?? null]);
  });
});

afterEach(() => {
  __resetBrowserSessionForTests();
});

describe('reads', () => {
  test('parallel reads share one request to the session route', async () => {
    const answer = deferred<BrowserSession | null>();
    __setSessionFetchForTests((force) => {
      fetches.push(force);
      return answer.promise;
    });
    const reads = [getBrowserSession(), getBrowserSession(), getBrowserSession()];
    answer.resolve(session('u1', 't1'));
    const results = await Promise.all(reads);
    expect(results.map((s) => s?.access_token)).toEqual(['t1', 't1', 't1']);
    expect(fetches).toEqual([false]);
    // The first answer is the starting state, not a change.
    expect(events).toEqual([]);
  });

  test('a fresh token is served from memory; one inside the refresh margin asks the server', async () => {
    let n = 0;
    __setSessionFetchForTests(async (force) => {
      fetches.push(force);
      n += 1;
      return n === 1 ? session('u1', 't1', SESSION_MIN_TTL_SECONDS - 30) : session('u1', 't2');
    });
    expect((await getBrowserSession())?.access_token).toBe('t1');
    // Past the answer-reuse window the store asks again: the token has < 120 s left.
    const realNow = Date.now;
    Date.now = () => realNow() + 11_000;
    try {
      expect((await getBrowserSession())?.access_token).toBe('t2');
      expect((await getBrowserSession())?.access_token).toBe('t2');
    } finally {
      Date.now = realNow;
    }
    expect(fetches).toEqual([false, false]);
    expect(events).toEqual([['TOKEN_REFRESHED', 't2']]);
  });

  test('force asks the server for a refresh even when the token is fresh', async () => {
    let n = 0;
    __setSessionFetchForTests(async (force) => {
      fetches.push(force);
      n += 1;
      return session('u1', `t${n}`);
    });
    await getBrowserSession();
    expect((await getBrowserSession({ force: true }))?.access_token).toBe('t2');
    expect(fetches).toEqual([false, true]);
  });

  test('an unanswered route leaves the session unknown, not signed out', async () => {
    __setSessionFetchForTests(async () => session('u1', 't1'));
    await getBrowserSession();
    __setSessionFetchForTests(async () => {
      throw new SessionUnavailableError(503);
    });
    await expect(getBrowserSession({ force: true })).rejects.toBeInstanceOf(SessionUnavailableError);
    __setSessionFetchForTests(async () => {
      throw new Error('must not be called');
    });
    expect((await getBrowserSession())?.access_token).toBe('t1');
    expect(events).toEqual([]);
  });
});

describe('authoritative writes', () => {
  test('a read started before a sign-out cannot bring the session back', async () => {
    __setSessionFetchForTests(async () => session('u1', 't1'));
    await getBrowserSession();
    const late = deferred<BrowserSession | null>();
    __setSessionFetchForTests(() => late.promise);
    const pending = getBrowserSession({ force: true });
    clearBrowserSession();
    late.resolve(session('u1', 't-stale'));
    expect(await pending).toBeNull();
    expect(await getBrowserSession()).toBeNull();
    expect(events).toEqual([['SIGNED_OUT', null]]);
  });

  test('sign-in, MFA upgrade and another user are each one event', async () => {
    __setSessionFetchForTests(async () => null);
    expect(await getBrowserSession()).toBeNull();
    adoptBrowserSession(session('u1', 't1'));
    adoptBrowserSession(session('u1', 't1'));
    adoptBrowserSession(session('u1', 't2'), 'MFA_CHALLENGE_VERIFIED');
    adoptBrowserSession(session('u2', 't3'));
    expect(events).toEqual([
      ['SIGNED_IN', 't1'],
      ['MFA_CHALLENGE_VERIFIED', 't2'],
      ['SIGNED_IN', 't3'],
    ]);
  });
});

describe('writes from the in-memory Supabase client', () => {
  test('an updated user is taken; the token is not', async () => {
    adoptBrowserSession(session('u1', 't1'));
    events = [];
    const updated = { ...session('u1', 't1'), refresh_token: '', user: { ...session('u1', 't1').user, user_metadata: { name: 'New' } } };
    noteClientSessionWrite(JSON.stringify(updated));
    expect(events).toEqual([['USER_UPDATED', 't1']]);
    expect((await getBrowserSession())?.user.user_metadata).toEqual({ name: 'New' });
  });

  test('a token the browser client minted itself is ignored and the server is asked again', async () => {
    adoptBrowserSession(session('u1', 't1'));
    events = [];
    const originalError = console.error;
    console.error = () => {};
    try {
      noteClientSessionWrite(JSON.stringify({ ...session('u1', 'minted'), refresh_token: 'browser-refresh' }));
    } finally {
      console.error = originalError;
    }
    expect(events).toEqual([]);
    __setSessionFetchForTests(async (force) => {
      fetches.push(force);
      return session('u1', 't1');
    });
    expect((await getBrowserSession())?.access_token).toBe('t1');
    expect(fetches).toEqual([false]);
  });
});
