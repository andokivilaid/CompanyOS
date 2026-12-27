import { expect, test } from 'bun:test';

import {
  buildMobileHandoffState,
  isPkceVerifier,
  parseMobileHandoffState,
} from './mobile-handoff';

const CHALLENGE = 'A'.repeat(43);

test('a state names its PKCE challenge and parses back', () => {
  const state = buildMobileHandoffState('opaque-state', CHALLENGE);
  expect(state).toBe(`opaque-state.${CHALLENGE}`);
  expect(parseMobileHandoffState(state)).toEqual({ state, codeChallenge: CHALLENGE });
});

test('a state without a valid challenge is refused', () => {
  for (const value of [null, '', 'plain-state', 'opaque.', 'opaque.short', `opaque.${'a'.repeat(129)}`]) {
    expect(parseMobileHandoffState(value)).toBeNull();
  }
});

test('a verifier is RFC 7636 base64url length 43 to 128', () => {
  expect(isPkceVerifier('v'.repeat(43))).toBe(true);
  expect(isPkceVerifier('v'.repeat(128))).toBe(true);
  expect(isPkceVerifier('v'.repeat(42))).toBe(false);
  expect(isPkceVerifier('v'.repeat(129))).toBe(false);
  expect(isPkceVerifier('has space')).toBe(false);
});
