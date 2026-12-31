import test from 'node:test';
import assert from 'node:assert/strict';

import { readCallbackError } from './callback-error.ts';

test('readCallbackError reads error and error_description from query or hash', () => {
  assert.deepEqual(
    readCallbackError(
      'kortix://auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+expired',
    ),
    {
      error: 'access_denied',
      errorCode: 'otp_expired',
      errorDescription: 'Email link expired',
    },
  );
  assert.deepEqual(
    readCallbackError(
      'kortix://auth/callback#error=server_error&error_description=Signup%20disabled',
    ),
    {
      error: 'server_error',
      errorCode: null,
      errorDescription: 'Signup disabled',
    },
  );
  assert.equal(readCallbackError('kortix://auth/callback?code=c1&state=s1'), null);
});
