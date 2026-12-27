import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { browserBindingCookieName, browserBoundVerifier, browserBindingMatches, unboundVerifier } from './oauth2-browser-binding';

test('the callback completes only with the secret of the browser that started the sign-in', () => {
  const stored = browserBoundVerifier('pkce-secret', 'browser-secret');
  expect(stored).not.toContain('browser-secret');
  expect(browserBindingMatches(stored)).toBe(false);
  expect(browserBindingMatches(stored, 'another-browser')).toBe(false);
  expect(browserBindingMatches(stored, 'browser-secret')).toBe(true);
  expect(unboundVerifier(stored)).toBe('pkce-secret');
});

test('a session stored without a browser hash never completes', () => {
  expect(browserBindingMatches('existing-pkce')).toBe(false);
  expect(browserBindingMatches('existing-pkce', 'any-browser')).toBe(false);
  expect(unboundVerifier('existing-pkce')).toBe('existing-pkce');
});

test('the binding cookie is named after the state, so two sign-ins in one browser keep their own', () => {
  const hash = (state: string) => createHash('sha256').update(state).digest('hex');
  expect(browserBindingCookieName(hash('state-a'))).toMatch(/^kortix_oauth_[0-9a-f]{16}$/);
  expect(browserBindingCookieName(hash('state-a'))).not.toBe(browserBindingCookieName(hash('state-b')));
});
