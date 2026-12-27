import { AuthRouteError, verifyMfaCode } from '@/lib/auth/session-api';

async function mfaClient() {
  const { createClient } = await import('./client');
  return createClient();
}

export interface FactorInfo {
  id: string;
  friendly_name?: string;
  factor_type?: string;
  status?: string;
  phone?: string;
  created_at?: string;
  updated_at?: string;
}

export interface PhoneVerificationEnroll {
  friendly_name: string;
  phone_number: string;
}

export interface PhoneVerificationChallenge {
  factor_id: string;
}

export interface PhoneVerificationVerify {
  factor_id: string;
  challenge_id: string;
  code: string;
}

export interface PhoneVerificationChallengeAndVerify {
  factor_id: string;
  code: string;
}

export interface PhoneVerificationResponse {
  success: boolean;
  message?: string;
  id?: string;
  expires_at?: string;
}

export interface EnrollFactorResponse {
  id: string;
  friendly_name: string;
  phone_number: string;
  qr_code?: string;
  secret?: string;
}

export interface ChallengeResponse {
  id: string;
  expires_at?: string;
}

export interface ListFactorsResponse {
  factors: FactorInfo[];
}

export interface EnrollingFactor {
  factorId: string;
  qr: string;
  secret?: string;
}

export interface AALResponse {
  current_level?: string;
  next_level?: string;
  current_authentication_methods?: string[];
  action_required?: string;
  message?: string;
  phone_verification_required?: boolean;
  user_created_at?: string;
  cutoff_date?: string;
  verification_required?: boolean;
  is_verified?: boolean;
  factors?: FactorInfo[];
}

/**
 * True when this session must pass a TOTP challenge before the app grants it
 * access: a verified TOTP factor is enrolled but the session itself is still
 * below aal2 — a fresh first-factor sign-in (KRTX-1386). A session that is
 * already aal2 verified the factor this sign-in; a session whose next level is
 * aal1 has no verified factor to challenge; a verified phone factor does not
 * enforce here, because its challenge needs an SMS round trip this flow does
 * not drive.
 */
export function mfaChallengeRequired(aal?: AALResponse | null): boolean {
  if (!aal || aal.current_level === 'aal2' || aal.next_level !== 'aal2') return false;
  return (aal.factors ?? []).some((f) => f.status === 'verified' && f.factor_type === 'totp');
}

type ValidatedUser = { id: string; created_at?: string; factors?: FactorInfo[] };

/** Older than this, the bootstrap's answer is no longer "this page load". */
const VALIDATED_USER_MAX_AGE_MS = 10_000;
let validatedUser: { user: ValidatedUser; at: number } | null = null;

/**
 * The auth bootstrap (`AuthProvider`) already asks the auth server for the
 * user (`getUser()`) before it clears `isLoading`. It hands that answer here so
 * the first `getAAL` — the `(app)` sign-in gate's — reads the same fresh
 * factors without a second `GET /auth/v1/user`. The gate starts only after
 * `isLoading` clears, so its own `getUser` was a second auth round trip in
 * series, and the whole app shell waited on it (dev, 2026-10-20: 160–360 ms).
 * Used once: later reads (Security tab after an unenroll) ask the server again.
 */
export function rememberValidatedUser(user: ValidatedUser | null): void {
  validatedUser = user ? { user, at: Date.now() } : null;
}

function takeValidatedUser(userId: string | undefined): ValidatedUser | null {
  const entry = validatedUser;
  validatedUser = null;
  if (!entry || !userId || entry.user.id !== userId) return null;
  return Date.now() - entry.at <= VALIDATED_USER_MAX_AGE_MS ? entry.user : null;
}

/**
 * Extract a human-readable message from an unknown thrown value. Preserves the
 * previous `error.message` behaviour for Error instances and Supabase error
 * objects (plain objects carrying a `message`), without using `any`.
 */
function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message ?? error);
  }
  return String(error);
}

/**
 * A failed code verify, rethrown with the route's status: the QueryClient never
 * sends a 4xx again (`lib/query-retry.ts`), and a refused code is final.
 */
function verifyFailure(prefix: string, error: unknown): Error {
  const message = `${prefix}: ${toErrorMessage(error)}`;
  return error instanceof AuthRouteError ? new AuthRouteError(message, error.status, error.code) : new Error(message);
}

// Cutoff date for new user phone verification requirement
// Users created after this date will be required to have phone verification
// Users created before this date are grandfathered in and not required to verify
const PHONE_VERIFICATION_CUTOFF_DATE = new Date('2025-12-24T00:09:30.000Z');

function isPhoneVerificationMandatory(): boolean {
  const envVal = process.env.NEXT_PUBLIC_PHONE_NUMBER_MANDATORY;
  if (!envVal) return false;
  return envVal.toLowerCase() === 'true';
}

/**
 * Create a challenge for an enrolled phone factor (sends the SMS code). Both
 * `createChallenge` and `resendSMS` run this same call; only their error
 * labels differ.
 */
async function challenge(factorId: string): Promise<ChallengeResponse> {
  const supabase = await mfaClient();

  const response = await supabase.auth.mfa.challenge({
    factorId: factorId,
  });

  if (response.error) {
    throw new Error(response.error.message);
  }

  if (!response.data) {
    throw new Error('No data returned from challenge');
  }

  return {
    id: response.data.id,
    expires_at: response.data.expires_at
      ? new Date(response.data.expires_at * 1000).toISOString()
      : undefined,
  };
}

function toFactorInfo(factor: {
  id: string;
  friendly_name?: string;
  factor_type?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
}): FactorInfo {
  return {
    id: factor.id,
    friendly_name: factor.friendly_name,
    factor_type: factor.factor_type,
    status: factor.status,
    phone: (factor as { phone?: string }).phone, // Phone property may not be in the type definition
    created_at: factor.created_at,
    updated_at: factor.updated_at,
  };
}

/**
 * The verdict per `current -> next` AAL combination, as the AAL gate reports it.
 * `diagnostic` is the status's `message`: a log line for support, never shown in
 * the UI (no surface renders `MFAStatus.message`), so it is not translated.
 */
const AAL_VERDICTS: Record<string, { actionRequired: string; diagnostic: string }> = {
  'aal1 -> aal1': { actionRequired: 'none', diagnostic: 'MFA is not enrolled for this account' },
  'aal1 -> aal2': {
    actionRequired: 'verify_mfa',
    diagnostic: 'MFA verification required to access full features',
  },
  'aal2 -> aal2': { actionRequired: 'none', diagnostic: 'MFA is verified and active' },
  'aal2 -> aal1': { actionRequired: 'reauthenticate', diagnostic: 'Session needs refresh due to MFA changes' },
};

export const supabaseMFAService = {
  /**
   * Enroll phone number for SMS-based 2FA
   */
  async enrollPhoneNumber(data: PhoneVerificationEnroll): Promise<EnrollFactorResponse> {
    const supabase = await mfaClient();

    try {
      const response = await supabase.auth.mfa.enroll({
        factorType: 'phone',
        friendlyName: data.friendly_name,
        phone: data.phone_number,
      });

      if (response.error) {
        throw new Error(response.error.message);
      }

      if (!response.data) {
        throw new Error('No data returned from enrollment');
      }

      return {
        id: response.data.id,
        friendly_name: data.friendly_name,
        phone_number: data.phone_number,
        qr_code: undefined, // Phone factors don't have QR codes
        secret: undefined, // Phone factors don't have secrets
      };
    } catch (error: unknown) {
      console.error('❌ Enroll phone factor failed:', error);
      throw new Error(`Failed to enroll phone factor: ${toErrorMessage(error)}`);
    }
  },

  /**
   * Enroll a new TOTP factor: the one place a TOTP factor is created.
   */
  async enrollTotp(): Promise<EnrollingFactor> {
    const supabase = await mfaClient();

    // An unverified factor is an enrollment someone walked away from (a
    // closed tab, a reload). It can never sign anyone in, and it holds the
    // friendly name the new one wants, so clear it before starting over.
    const { data: listed } = await supabase.auth.mfa.listFactors();
    for (const stale of listed?.all ?? []) {
      if (stale.factor_type === 'totp' && stale.status === 'unverified') {
        await supabase.auth.mfa.unenroll({ factorId: stale.id });
      }
    }
    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: `Authenticator (${new Date().toISOString().slice(0, 10)})`,
    });
    if (error) throw new Error(error.message);
    if (!data?.totp?.qr_code) throw new Error('Enrollment returned no QR code');
    return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  },

  /**
   * Create a challenge for an enrolled phone factor (sends SMS)
   */
  async createChallenge(data: PhoneVerificationChallenge): Promise<ChallengeResponse> {
    try {
      return await challenge(data.factor_id);
    } catch (error: unknown) {
      console.error('❌ Create SMS challenge failed:', error);
      throw new Error(`Failed to create SMS challenge: ${toErrorMessage(error)}`);
    }
  },

  /**
   * Verify SMS code for phone verification
   */
  async verifyChallenge(data: PhoneVerificationVerify): Promise<PhoneVerificationResponse> {
    try {
      // Server-side: GoTrue answers a new aal2 session, which belongs in the
      // HttpOnly cookie, never in this page.
      await verifyMfaCode({
        factorId: data.factor_id,
        challengeId: data.challenge_id,
        code: data.code,
      });

      return {
        success: true,
      };
    } catch (error: unknown) {
      console.error('❌ Verify challenge failed:', error);
      throw verifyFailure('Failed to verify SMS code', error);
    }
  },

  /**
   * Create challenge and verify in one step
   */
  async challengeAndVerify(
    data: PhoneVerificationChallengeAndVerify,
  ): Promise<PhoneVerificationResponse> {
    try {
      // Server-side: GoTrue answers a new aal2 session, which belongs in the
      // HttpOnly cookie, never in this page.
      await verifyMfaCode({ factorId: data.factor_id, code: data.code });

      return {
        success: true,
      };
    } catch (error: unknown) {
      console.error('❌ Verify code failed:', error);
      throw verifyFailure('Failed to verify the code', error);
    }
  },

  /**
   * Resend SMS code (create new challenge for existing factor)
   */
  async resendSMS(factorId: string): Promise<ChallengeResponse> {
    try {
      return await challenge(factorId);
    } catch (error: unknown) {
      console.error('❌ Resend SMS failed:', error);
      throw new Error(`Failed to resend SMS: ${toErrorMessage(error)}`);
    }
  },

  /**
   * List all enrolled MFA factors
   */
  async listFactors(): Promise<ListFactorsResponse> {
    const supabase = await mfaClient();

    try {
      const {
        data: { user },
        error,
      } = await supabase.auth.getUser();

      if (error) {
        throw new Error(error.message);
      }

      if (!user) {
        throw new Error('User not found');
      }

      const factors: FactorInfo[] = [];

      if (user.factors) {
        for (const factor of user.factors) {
          factors.push(toFactorInfo(factor));
        }
      }

      return { factors };
    } catch (error: unknown) {
      console.error('❌ List factors failed:', error);
      throw new Error(`Failed to list factors: ${toErrorMessage(error)}`);
    }
  },

  /**
   * Remove phone verification from account
   */
  async unenrollFactor(factorId: string): Promise<PhoneVerificationResponse> {
    const supabase = await mfaClient();

    try {
      const response = await supabase.auth.mfa.unenroll({
        factorId: factorId,
      });

      if (response.error) {
        throw new Error(response.error.message);
      }

      return {
        success: true,
      };
    } catch (error: unknown) {
      console.error('❌ Unenroll factor failed:', error);
      throw new Error(`Failed to unenroll phone factor: ${toErrorMessage(error)}`);
    }
  },

  /**
   * Get Authenticator Assurance Level
   */
  async getAAL(): Promise<AALResponse> {
    const supabase = await mfaClient();

    // If no active Supabase session (e.g. pre-login), return safe defaults.
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) {
      return {
        current_level: 'aal1',
        next_level: 'aal1',
        current_authentication_methods: [],
        action_required: 'none',
        phone_verification_required: false,
        user_created_at: undefined,
        cutoff_date: PHONE_VERIFICATION_CUTOFF_DATE.toISOString(),
        verification_required: false,
        is_verified: false,
        factors: [],
      };
    }

    try {
      const aalResponse = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();

      if (aalResponse.error) {
        throw new Error(aalResponse.error.message);
      }

      const known = takeValidatedUser(session.user?.id);
      const {
        data: { user },
        error: userError,
      } = known ? { data: { user: known }, error: null } : await supabase.auth.getUser();

      if (userError) {
        throw new Error(userError.message);
      }

      if (!user) {
        throw new Error('User not found');
      }

      let userCreatedAt: Date | null = null;
      if (user.created_at) {
        try {
          userCreatedAt = new Date(user.created_at);
        } catch (e) {
          console.error('Failed to parse user created_at:', e);
          userCreatedAt = new Date();
        }
      }

      const isNewUser = userCreatedAt && userCreatedAt >= PHONE_VERIFICATION_CUTOFF_DATE;

      const factors: FactorInfo[] = [];
      let hasVerifiedPhone = false;

      if (user.factors) {
        for (const factor of user.factors) {
          factors.push(toFactorInfo(factor));

          if (factor.factor_type === 'phone') {
            if (factor.status === 'verified') {
              hasVerifiedPhone = true;
            }
          }
        }
      }

      const current = aalResponse.data?.currentLevel;
      const nextLevel = aalResponse.data?.nextLevel;

      const { actionRequired, diagnostic: message } = AAL_VERDICTS[`${current} -> ${nextLevel}`] ?? {
        actionRequired: 'unknown',
        diagnostic: `Unknown AAL combination: ${current} -> ${nextLevel}`,
      };

      // A new user whose first session starts below aal2, or any session the
      // AAL gate sends to verify_mfa, owes verification; the mandatory flag
      // then decides both answers.
      const aalGateVerificationRequired =
        (isNewUser && current === 'aal1' && nextLevel === 'aal1') ||
        actionRequired === 'verify_mfa';
      const phoneVerificationRequired = isNewUser && isPhoneVerificationMandatory();
      const verificationRequired = !!(
        isNewUser &&
        aalGateVerificationRequired &&
        isPhoneVerificationMandatory()
      );

      return {
        current_level: current ?? undefined,
        next_level: nextLevel ?? undefined,
        // Supabase types currentAuthenticationMethods as string[] | AMREntry[];
        // `any` keeps the `.method` access valid across both arms of the union.
        current_authentication_methods:
          aalResponse.data?.currentAuthenticationMethods?.map((m: any) => m.method) || [],
        action_required: actionRequired,
        message: message,
        phone_verification_required: phoneVerificationRequired ?? false,
        user_created_at: userCreatedAt?.toISOString(),
        cutoff_date: PHONE_VERIFICATION_CUTOFF_DATE.toISOString(),
        verification_required: verificationRequired ?? undefined,
        is_verified: hasVerifiedPhone,
        factors: factors,
      };
    } catch (error: unknown) {
      console.error('❌ Get AAL failed:', error);
      throw new Error(`Failed to get AAL: ${toErrorMessage(error)}`);
    }
  },
};
