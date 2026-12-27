import assert from 'node:assert/strict';
import test from 'node:test';

import { buildMobileSessionHandoffUrl, parseMobileHandoffState } from './mobile-handoff.ts';

const CHALLENGE = 'A'.repeat(43);
const STATE = `native-state.${CHALLENGE}`;

// KRTX-6025: the handoff URL carries a one-time, PKCE-bound code and the app's
// state — never a Supabase access or refresh token.
test('buildMobileSessionHandoffUrl uses the verified HTTPS callback for a Kortix web origin, code only', () => {
  const url = buildMobileSessionHandoffUrl({
    origin: 'https://kortix.com',
    state: STATE,
    code: 'handoff-code',
  });
  assert.equal(
    url,
    `https://kortix.com/auth/callback?mobile_callback=1&state=${STATE}&handoff_code=handoff-code`,
  );
  const parsed = new URL(url!);
  assert.equal(parsed.searchParams.has('access_token'), false);
  assert.equal(parsed.searchParams.has('refresh_token'), false);
});

test('buildMobileSessionHandoffUrl preserves the native scheme for non-production origins, code only', () => {
  const url = buildMobileSessionHandoffUrl({
    origin: 'http://localhost:3000',
    state: STATE,
    code: 'handoff-code',
  });
  assert.equal(
    url,
    `kortix://auth/callback?mobile_callback=1&state=${STATE}&handoff_code=handoff-code`,
  );
  assert.ok(!url!.includes('access_token'));
  assert.ok(!url!.includes('refresh_token'));
});

test('buildMobileSessionHandoffUrl rejects a missing code or a state without a PKCE challenge', () => {
  assert.equal(
    buildMobileSessionHandoffUrl({ origin: 'https://kortix.com', state: STATE, code: '' }),
    null,
  );
  assert.equal(
    buildMobileSessionHandoffUrl({ origin: 'https://kortix.com', state: 'native-state', code: 'c' }),
    null,
  );
});

test('parseMobileHandoffState reads the challenge and rejects a plain state', () => {
  assert.deepEqual(parseMobileHandoffState(STATE), { state: STATE, codeChallenge: CHALLENGE });
  assert.equal(parseMobileHandoffState('native-state'), null);
});
