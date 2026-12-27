import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { createKortix } from '../client/kortix';
import { clearSessionRuntime } from './session-runtime-registry';
import { getSessionComputerStatus, type SessionComputerStatus } from './computer-status';

/**
 * `GET /kortix/computer` on a session's daemon: whether this session has the
 * person's own computer (`ComputerLinkStatus` in `@kortix/api-contract`). The
 * web session header polls it; `?link=1` asks the daemon to link now.
 */

const LINKED: SessionComputerStatus = {
  linked: true,
  computer: { name: 'Test Laptop', os: 'macos', user: 'tester', home: '/Users/tester' },
  allows: { files: true, write: true, clipboard: true, open: true, notify: false },
  mount: { state: 'mounted' },
  mapped: ['/Users', '/var/folders', '/private/var/folders'],
  unavailable: null,
  since: '2026-12-05T10:00:00.000Z',
};

const NO_COMPUTER: SessionComputerStatus = {
  linked: false,
  computer: null,
  allows: { files: false, write: false, clipboard: false, open: false, notify: false },
  mount: { state: 'none' },
  mapped: [],
  unavailable: { reason: 'no_computer', message: 'Connect your computer to Kortix first.' },
  since: null,
};

const getToken = async () => 'tok';
let calls: string[] = [];
function answer(status: number, body: unknown) {
  calls = [];
  globalThis.fetch = mock(async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.includes('/sessions/SESS-C/start')) {
      return new Response(
        JSON.stringify({
          stage: 'ready',
          agent_name: 'agent',
          retriable: false,
          sandbox: { external_id: 'sb-C' },
          runtime_session_id: 'rs-C',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  clearSessionRuntime('PROJ', 'SESS-C');
  createKortix({ backendUrl: 'http://test.local', getToken });
});

describe('getSessionComputerStatus', () => {
  test('reads the daemon route on the given runtime and returns its status', async () => {
    answer(200, LINKED);
    const status = await getSessionComputerStatus('http://test.local/p/sb-1/8000');
    expect(calls).toEqual(['http://test.local/p/sb-1/8000/kortix/computer']);
    expect(status).toEqual(LINKED);
  });

  test('`link: true` asks the daemon to link now', async () => {
    answer(200, NO_COMPUTER);
    const status = await getSessionComputerStatus('http://test.local/p/sb-1/8000', { link: true });
    expect(calls).toEqual(['http://test.local/p/sb-1/8000/kortix/computer?link=1']);
    expect(status?.unavailable?.reason).toBe('no_computer');
  });

  test('a daemon older than the computer link answers 404: null, not an error', async () => {
    answer(404, { error: 'not found' });
    expect(await getSessionComputerStatus('http://test.local/p/sb-1/8000')).toBeNull();
  });

  test('no runtime yet: null, and no request', async () => {
    answer(200, LINKED);
    expect(await getSessionComputerStatus(null)).toBeNull();
    expect(calls).toEqual([]);
  });

  test('another failure throws with the status', async () => {
    answer(503, { error: 'unavailable' });
    await expect(getSessionComputerStatus('http://test.local/p/sb-1/8000')).rejects.toThrow('503');
  });

  test('a body that is not a status throws', async () => {
    answer(200, { linked: 'yes' });
    await expect(getSessionComputerStatus('http://test.local/p/sb-1/8000')).rejects.toThrow();
  });
});

describe('session(pid, sid).computerStatus()', () => {
  test('before the session has a runtime: null, no request, no throw', async () => {
    answer(200, LINKED);
    const k = createKortix({ backendUrl: 'http://test.local', getToken });
    expect(await k.session('PROJ', 'SESS-NEVER').computerStatus()).toBeNull();
    expect(calls).toEqual([]);
  });

  test("once ready, reads THIS session's daemon", async () => {
    answer(200, LINKED);
    const k = createKortix({ backendUrl: 'http://test.local', getToken });
    const s = k.session('PROJ', 'SESS-C');
    await s.ensureReady();
    calls = [];
    expect(await s.computerStatus({ link: true })).toEqual(LINKED);
    expect(calls).toEqual(['http://test.local/p/sb-C/8000/kortix/computer?link=1']);
  });
});
