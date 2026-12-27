import { expect, mock, spyOn, test } from 'bun:test';

mock.module('@/lib/utils/reset-client-state', () => ({ resetClientState: async () => {} }));
mock.module('@kortix/ui/internal/notifications/web-push', () => ({ stopWebPush: async () => {} }));

const { performSignOut } = await import('./perform-sign-out');
const { __resetSignOutLatchForTests } = await import('./sign-out-sequence');

test('the shared sign-out finalizes, then ends the HttpOnly session on the server, then leaves', async () => {
  const calls: string[] = [];
  const request = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) =>
    String(input).startsWith('/api/auth/session')
      ? Response.json({ error: null })
      : new Response(null, { status: 204 })) as typeof fetch);
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { assign: (url: string) => calls.push(url) } } });
  try {
    await performSignOut();
    expect(request.mock.calls[0]?.[0]).toBe('/api/auth/sign-out');
    expect(request.mock.calls[0]?.[1]?.method).toBe('POST');
    // The page cannot expire an HttpOnly cookie: the server revokes and expires it.
    expect(request.mock.calls[1]?.[0]).toBe('/api/auth/session?scope=global');
    expect(request.mock.calls[1]?.[1]?.method).toBe('DELETE');
    expect(request.mock.calls).toHaveLength(2);
    expect(calls).toEqual(['/auth']);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    errors.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a revoke GoTrue refuses still expires the cookie: the server is asked to drop it without a revoke', async () => {
  __resetSignOutLatchForTests();
  const calls: string[] = [];
  const request = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) =>
    String(input).startsWith('/api/auth/session?scope=global') || String(input).startsWith('/api/auth/session?scope=local')
      ? Response.json({ error: { name: 'AuthApiError', message: 'upstream down', status: 500 } })
      : String(input).startsWith('/api/auth/session')
        ? Response.json({ error: null })
        : new Response(null, { status: 204 })) as typeof fetch);
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { assign: (url: string) => calls.push(url) } } });
  try {
    await performSignOut();
    const urls = request.mock.calls.map((call) => String(call[0]));
    expect(urls).toContain('/api/auth/session?scope=global');
    expect(urls).toContain('/api/auth/session?scope=local');
    expect(urls).toContain('/api/auth/session?scope=none');
    expect(calls).toEqual(['/auth']);
  } finally {
    request.mockRestore();
    errors.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
