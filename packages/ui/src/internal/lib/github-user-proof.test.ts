import { afterEach, expect, test } from 'bun:test';

import { requestGitHubUserProof } from './github-user-proof';

/**
 * KRTX-5472: the GitHub verification popup of Migrate repository, Change
 * repository and `/workspaces/new` always settles. A blocked popup, an error
 * from the callback page and a popup the person closes each end the
 * verification with a message, and a message from another origin is ignored.
 */

const ORIGIN = 'https://app.synthetic.test';

interface FakeWindow {
  popup: { closed: boolean; focus: () => void } | null;
  listeners: Array<(event: { origin: string; data: unknown }) => void>;
  intervals: Array<() => void>;
}

function installWindow(popupOpens: boolean): FakeWindow {
  const fake: FakeWindow = {
    popup: popupOpens ? { closed: false, focus: () => {} } : null,
    listeners: [],
    intervals: [],
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: ORIGIN },
      open: () => fake.popup,
      addEventListener: (_type: string, listener: FakeWindow['listeners'][number]) => fake.listeners.push(listener),
      removeEventListener: (_type: string, listener: FakeWindow['listeners'][number]) => {
        fake.listeners = fake.listeners.filter((entry) => entry !== listener);
      },
      setInterval: (callback: () => void) => fake.intervals.push(callback),
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
  });
  return fake;
}

function post(fake: FakeWindow, origin: string, data: unknown) {
  for (const listener of [...fake.listeners]) listener({ origin, data });
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window');
});

test('a blocked popup rejects at once with how to allow it', async () => {
  installWindow(false);
  await expect(requestGitHubUserProof()).rejects.toThrow('Allow pop-ups to verify your GitHub access.');
});

test('the callback page error ends the verification with its message', async () => {
  const fake = installWindow(true);
  const proof = requestGitHubUserProof();
  post(fake, ORIGIN, { type: 'github-connect-error', message: 'access_denied' });
  await expect(proof).rejects.toThrow('access_denied');
  expect(fake.listeners).toHaveLength(0);
});

test('closing the popup cancels the verification', async () => {
  const fake = installWindow(true);
  const proof = requestGitHubUserProof();
  if (fake.popup) fake.popup.closed = true;
  for (const tick of fake.intervals) tick();
  await expect(proof).rejects.toThrow('GitHub verification was cancelled.');
});

test('a token from another origin is ignored; the same-origin token resolves', async () => {
  const fake = installWindow(true);
  const proof = requestGitHubUserProof();
  post(fake, 'https://attacker.synthetic.test', { type: 'github-connect-success', provider_token: 'foreign' });
  post(fake, ORIGIN, { type: 'github-connect-success', provider_token: 'synthetic-token' });
  await expect(proof).resolves.toBe('synthetic-token');
});
