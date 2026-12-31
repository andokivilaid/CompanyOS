import { describe, expect, test } from 'bun:test';

import {
  isPasswordRecoveryUrl,
  MIN_RECOVERY_PASSWORD_LENGTH,
  validateNewPassword,
} from './password-recovery';

describe('isPasswordRecoveryUrl', () => {
  test('matches query and hash type=recovery on auth callback URLs', () => {
    expect(isPasswordRecoveryUrl('kortix://auth/callback?state=s1&type=recovery&code=c1')).toBe(true);
    expect(isPasswordRecoveryUrl('kortix://auth/callback?state=s1#access_token=a&refresh_token=r&type=recovery')).toBe(true);
    expect(isPasswordRecoveryUrl('https://kortix.com/auth/callback?type=recovery&code=c1')).toBe(true);
  });

  test('matches legacy reset-password URLs', () => {
    expect(isPasswordRecoveryUrl('kortix://auth/reset-password#access_token=a&refresh_token=r')).toBe(true);
    expect(isPasswordRecoveryUrl('kortix:///auth/reset-password?code=c1')).toBe(true);
    expect(isPasswordRecoveryUrl('https://kortix.com/auth/reset-password?code=c1')).toBe(true);
  });

  test('ignores normal sign-in callbacks and invalid URLs', () => {
    expect(isPasswordRecoveryUrl('kortix://auth/callback?state=s1&code=c1')).toBe(false);
    expect(isPasswordRecoveryUrl('kortix://auth/callback?type=magiclink&code=c1')).toBe(false);
    expect(isPasswordRecoveryUrl('not a url')).toBe(false);
  });
});

describe('validateNewPassword', () => {
  test('enforces minimum length and matching confirmation', () => {
    expect(MIN_RECOVERY_PASSWORD_LENGTH).toBe(8);
    expect(validateNewPassword('short', 'short')).toBe('too_short');
    expect(validateNewPassword('longenough', 'different')).toBe('mismatch');
    expect(validateNewPassword('longenough', 'longenough')).toBeNull();
  });
});
