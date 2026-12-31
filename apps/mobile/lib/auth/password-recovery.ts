/**
 * Password recovery helpers (pure, bun-tested).
 *
 * Identifies recovery deep links (query or hash `type=recovery`, plus legacy
 * `/auth/reset-password` links) and validates new-password input for
 * `app/auth/reset-password.tsx`.
 */

export const MIN_RECOVERY_PASSWORD_LENGTH = 8;

export type PasswordValidationError = 'too_short' | 'mismatch' | null;

export function isPasswordRecoveryUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    if (
      (protocol === 'kortix:' &&
        ((host === 'auth' && pathname === '/reset-password') ||
          (host === '' && pathname === '/auth/reset-password'))) ||
      (protocol === 'https:' && pathname === '/auth/reset-password')
    ) {
      return true;
    }

    if (parsed.searchParams.get('type') === 'recovery') {
      return true;
    }

    if (parsed.hash.startsWith('#')) {
      const hashParams = new URLSearchParams(parsed.hash.slice(1));
      if (hashParams.get('type') === 'recovery') {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

export function validateNewPassword(password: string, confirm: string): PasswordValidationError {
  if (password.length < MIN_RECOVERY_PASSWORD_LENGTH) return 'too_short';
  if (password !== confirm) return 'mismatch';
  return null;
}
