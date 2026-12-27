'use client';

/**
 * Global TOTP step-up machinery, three pieces sharing one challenge dialog:
 *
 * - `MfaStepUpPrompt` — the SDK's api-client dispatches `kortix:mfa-required`
 *   whenever ANY backend call is denied with the coded 403
 *   `account_mfa_required` (account-wide "Require MFA" is on and this session is
 *   aal1). The first event loads and mounts this prompt (`SecurityPromptHosts`
 *   in the root layout). It walks the user through a TOTP challenge, upgrading
 *   the Supabase session to aal2 so the retried action passes the IAM gate.
 * - `MfaGate` — mounted in the `(app)` shell (KRTX-1386). An aal1 session with
 *   a verified TOTP factor gets the challenge INSTEAD of the app: an enrolled
 *   second factor that no sign-in ever asks for protects nothing. Nothing under
 *   the shell mounts or fetches until the code verifies and the session is aal2.
 * - `requestMfaStepUp` — the "run now, or after the code verifies" helper for
 *   sensitive client actions; the Security tab defers remove-factor and
 *   sign-out-other-devices behind it.
 *
 * `MfaChallengeDialog` is the one dialog both mount. It picks a verified factor
 * (TOTP preferred — an SMS code cannot be produced here), runs
 * `challengeAndVerify`, and dispatches `kortix:mfa-verified` on success so
 * deferred actions resume.
 *
 * Members with NO enrolled factor get a "Set up authenticator" action that
 * opens Settings → Security instead of a dead-end code prompt.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { Button } from '@kortix/ui/button';
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
  REGEXP_ONLY_DIGITS,
} from '@kortix/ui/input-otp';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@kortix/ui/dialog';
import { SessionDotMatrix } from '@kortix/ui/dot-matrix/session-dot-matrix';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import Loading from '@kortix/ui/loading';
import { successToast } from '@kortix/ui/toast';
import { performSignOut } from '@/lib/auth/perform-sign-out';
import { invalidateTokenCache } from '@/lib/auth-token';
import { type AALResponse, mfaChallengeRequired, supabaseMFAService } from '@/lib/supabase/mfa';
import { ProjectPendingScreen } from '@/components/projects/project-pending-screen';
import { useAuth } from '@/features/providers/auth-provider';
import { MFA_AAL_QUERY_KEY, MFA_FACTORS_QUERY_KEY } from '@/hooks/account/use-mfa';
import { useTranslations } from '@/i18n/use-translations';

import {
  MFA_REQUIRED_EVENT,
  MFA_VERIFIED_EVENT,
  armPendingMfaAction,
  clearPendingMfaAction,
} from '@kortix/ui/internal/auth/mfa-pending-action';

export { MFA_REQUIRED_EVENT, MFA_VERIFIED_EVENT };

/**
 * Run `action` now, or — while this session still owes a TOTP challenge — open
 * the step-up dialog first and run `action` once the code verifies. One action
 * is armed at a time (the latest wins) and cancelling the dialog drops it.
 */
export function requestMfaStepUp(challengeRequired: boolean, action: () => void): void {
  if (!challengeRequired) {
    action();
    return;
  }
  armPendingMfaAction(action);
  window.dispatchEvent(new CustomEvent(MFA_REQUIRED_EVENT));
}

interface MfaChallengeDialogProps {
  open: boolean;
  /**
   * Whether the dialog may be closed without verifying. The sign-in gate
   * renders it non-dismissible: an aal1 session with a verified TOTP factor
   * cannot reach the app until the code verifies.
   */
  dismissible: boolean;
  onDismiss?: () => void;
  /** Called after a successful verification, before the verified event. */
  onVerified?: () => void;
}

export function MfaChallengeDialog({ open, dismissible, onDismiss, onVerified }: MfaChallengeDialogProps) {
  const t = useTranslations('mfaStepUp');
  const [code, setCode] = useState('');
  const queryClient = useQueryClient();

  const factorsQuery = useQuery({
    queryKey: MFA_FACTORS_QUERY_KEY,
    queryFn: () => supabaseMFAService.listFactors(),
    enabled: open,
    staleTime: 10_000,
  });

  const verified = (factorsQuery.data?.factors ?? []).filter((f) => f.status === 'verified');
  // The challenge is a TOTP code: prefer the TOTP factor so an account that
  // also carries a verified phone factor is never asked for an SMS code this
  // dialog cannot send.
  const factor = verified.find((f) => f.factor_type === 'totp') ?? verified[0] ?? null;

  const verify = useMutation({
    mutationFn: async () => {
      if (!factor) throw new Error('No verified factor enrolled');
      await supabaseMFAService.challengeAndVerify({ factor_id: factor.id, code });
    },
    onSuccess: () => {
      // challengeAndVerify minted a fresh aal2 JWT into Supabase storage, but
      // the api-client caches the access token for 30s — without busting it the
      // next request would replay the stale aal1 token and be denied again.
      // Invalidate so every caller (and the MfaGate's AAL answer, which is what
      // releases the gate) reads the aal2 token.
      invalidateTokenCache();
      // A verified code IS the aal2 answer: Supabase upgraded this session
      // before `challengeAndVerify` resolved. Record it before anything
      // re-reads. The gate used to wait for a fresh AAL read (a `getUser`
      // network call); until it landed, "Verified" showed over an emptied
      // prompt, and a read that failed kept the old aal1 answer, so the code
      // had to be entered twice.
      queryClient.setQueryData<AALResponse>(MFA_AAL_QUERY_KEY, (aal) =>
        aal ? { ...aal, current_level: 'aal2', action_required: 'none' } : aal,
      );
      successToast(t('verified'));
      setCode('');
      // Refetch active queries so reads that failed while the session was aal1
      // recover on their own — the screen the user was on repopulates without a
      // manual reload. (Mutations still need a manual retry; react-query dedupes
      // the refetch storm.)
      queryClient.invalidateQueries();
      onVerified?.();
      window.dispatchEvent(new CustomEvent(MFA_VERIFIED_EVENT));
    },
    // The inline alert under the code shows a wrong code. Without this no-op the
    // QueryClient's default mutation `onError` adds a second, raw toast.
    onError: () => {},
  });
  const canVerify = code.length === 6 && !verify.isPending;
  const noFactor = !factorsQuery.isLoading && !factor;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !dismissible) return;
        if (!next) setCode('');
        onDismiss?.();
      }}
    >
      {/* Full screen: the challenge replaces the page instead of floating on a
          dimmed one. The dialog still owns focus, Escape and the a11y tree. */}
      <DialogContent
        showOverlay={false}
        hideCloseButton
        className="bg-background inset-0 flex h-dvh max-w-none translate-x-0 translate-y-0 items-center justify-center overflow-y-auto rounded-none border-0 p-6 shadow-none data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100 sm:max-w-none sm:rounded-none"
      >
        <div className="flex w-full max-w-sm flex-col">
          {/* The mark above the title, as on the (auth) pages. */}
          <KortixLogo variant="icon" size={22} className="text-foreground" />
          <DialogTitle className="mt-6 text-xl font-medium tracking-tight">
            {noFactor ? t('noFactorTitle') : t('title')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground mt-3 text-sm text-pretty">
            {noFactor ? t('noFactorDescription') : dismissible ? t('actionDescription') : t('gateDescription')}
          </DialogDescription>

          {factorsQuery.isLoading ? (
            <div className="mt-8">
              <Loading className="size-4" />
            </div>
          ) : factor ? (
            <form
              className="mt-8 flex flex-col"
              onSubmit={(e) => {
                e.preventDefault();
                if (canVerify) verify.mutate();
              }}
            >
              <label htmlFor="mfa-code" className="text-sm font-medium">
                {t('codeLabel')}
              </label>
              <CodeCells
                code={code}
                invalid={verify.isError}
                onChange={(next) => {
                  if (verify.isError) verify.reset();
                  setCode(next);
                }}
              />
              {verify.isError ? (
                <p id="mfa-code-error" role="alert" className="text-destructive mt-2 text-sm">
                  {t('invalidCode')}
                </p>
              ) : null}
              <div className="mt-10 flex items-center justify-between">
                {dismissible ? (
                  <Button type="button" variant="secondary" onClick={() => onDismiss?.()}>
                    {t('cancel')}
                  </Button>
                ) : (
                  // Escape hatch for a lost authenticator: the same sign-out every
                  // in-app control runs. Without it the non-dismissible gate would be
                  // a lockout with no way back to /auth.
                  <Button type="button" variant="secondary" onClick={() => void performSignOut()}>
                    {t('signOut')}
                  </Button>
                )}
                <Button
                  type="button"
                  onClick={() => {
                    if (canVerify) verify.mutate();
                  }}
                  disabled={!canVerify}
                  className="gap-1.5"
                >
                  {verify.isPending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
                  {t('verify')}
                </Button>
              </div>
            </form>
          ) : dismissible ? (
            <div className="mt-10 flex items-center justify-between">
              <Button type="button" variant="secondary" onClick={() => onDismiss?.()}>
                {t('cancel')}
              </Button>
              {/* A route, not the settings overlay store: the overlay is not
                  mounted where the denied request came from (a project the
                  gate denied renders no `ProjectShell`). Dismissing drops the
                  armed action; the user retries it once enrolled. */}
              <Button asChild>
                <Link href="/settings/security" onClick={() => onDismiss?.()}>
                  {t('setUp')}
                </Link>
              </Button>
            </div>
          ) : (
            <Button type="button" variant="secondary" className="mt-10 self-start" onClick={() => void performSignOut()}>
              {t('signOut')}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The six-digit code: InputOTP, two groups of three. */
function CodeCells({
  code,
  invalid,
  onChange,
}: {
  code: string;
  invalid: boolean;
  onChange: (code: string) => void;
}) {
  return (
    <InputOTP
      id="mfa-code"
      maxLength={6}
      pattern={REGEXP_ONLY_DIGITS}
      pasteTransformer={(pasted) => pasted.replace(/[\s-]/g, '')}
      value={code}
      onChange={onChange}
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? 'mfa-code-error' : undefined}
      autoFocus
      containerClassName="mt-2 gap-2 self-start"
    >
      <InputOTPGroup>
        {[0, 1, 2].map((i) => (
          <InputOTPSlot key={i} index={i} aria-invalid={invalid || undefined} />
        ))}
      </InputOTPGroup>
      <InputOTPSeparator />
      <InputOTPGroup>
        {[3, 4, 5].map((i) => (
          <InputOTPSlot key={i} index={i} aria-invalid={invalid || undefined} />
        ))}
      </InputOTPGroup>
    </InputOTP>
  );
}

/** Opens as it mounts, for the event that loaded it, and again on each later event. */
export function MfaStepUpPrompt() {
  const [open, setOpen] = useState(true);

  useEffect(() => {
    const onRequired = () => setOpen(true);
    window.addEventListener(MFA_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(MFA_REQUIRED_EVENT, onRequired);
  }, []);

  return (
    <MfaChallengeDialog
      open={open}
      dismissible
      onDismiss={() => {
        clearPendingMfaAction();
        setOpen(false);
      }}
      onVerified={() => setOpen(false)}
    />
  );
}

/**
 * The sign-in gate for the `(app)` shell. When a verified TOTP factor is
 * enrolled and this session is still aal1 (a fresh magic-link sign-in), the
 * challenge renders instead of the app and stays up until the session is aal2.
 *
 * The hold covers BOTH windows that could otherwise fetch with an aal1 token:
 * the auth provider's bootstrap (the stored session is already live for the
 * SDK's token cache before `isLoading` clears) and this gate's own first AAL
 * read. During both the shell renders a neutral loading frame instead of the
 * app. Two fail-opens, both bounded: an AAL read that ERRORS releases the app
 * (the account-wide `account_mfa_required` backend gate still covers that
 * session when the policy is on, and the Security tab's own step-up still
 * guards its sensitive actions), and an auth bootstrap that never completes
 * ends in the provider's bootstrapError path, same as before this gate.
 */
export function MfaGate({ children }: { children?: React.ReactNode }) {
  const { session, isLoading, bootstrapError } = useAuth();
  const aalQuery = useQuery({
    queryKey: MFA_AAL_QUERY_KEY,
    queryFn: () => supabaseMFAService.getAAL(),
    enabled: !isLoading && !!session,
    staleTime: 10_000,
  });
  // `!!session` keeps the gate off once the session is gone: `performSignOut`
  // from the dialog's escape hatch must not leave a stale aal1 answer gating
  // the signed-out document.
  const enforced = !!session && !isLoading && mfaChallengeRequired(aalQuery.data);
  const deciding = isLoading || (!!session && aalQuery.isPending);

  if (bootstrapError) return <ProjectPendingScreen />;

  return (
    <>
      {deciding || enforced ? (
        // A neutral full-screen frame for the window while the gate decides —
        // never the app, never blank.
        <div className="bg-background grid h-dvh place-items-center">
          <Loading className="size-6" />
        </div>
      ) : (
        children
      )}
      <MfaChallengeDialog open={enforced} dismissible={false} />
    </>
  );
}
