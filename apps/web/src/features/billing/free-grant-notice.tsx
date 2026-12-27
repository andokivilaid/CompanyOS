'use client';

/**
 * The one line that says why a Free workspace has no free credits.
 *
 * The Free plan's monthly credits go to a person's first workspace only
 * (Workspaces, design.md §3.2 C6). A further workspace starts on Free with 0
 * credits; `credits.free_grant.eligible` is false there. Without this line the
 * workspace reads "Free · Active · 0 credits" and the person learns why only
 * when a session is refused (review finding 10).
 *
 * The workspace that holds the person's free credits is named when the API
 * reports it (`claimed_workspace_id`, set only for a member of it) and its
 * record is readable. Otherwise the line states the rule. A first workspace
 * made while the signup trial was on holds no free credits: the line names its
 * unused trial instead, and claims nothing once that is used (KRTX-6076).
 */
import { type AccountState } from '@kortix/sdk';
import { useWorkspace } from '@kortix/sdk/react';
import { cn } from '@kortix/ui';
import { useAccountState, useSignupTrialOffer } from '@kortix/ui/internal/billing/index';
import Link from 'next/link';

import { useTranslations } from '@/i18n/use-translations';

/** True when the line applies: Free, no subscription, no comp, not eligible. */
export function showsFreeGrantNotice(state: AccountState | null | undefined): boolean {
  if (!state) return false;
  if (state.credits?.free_grant?.eligible !== false) return false;
  // The signup trial offer replaces the line: the trial is how this workspace gets credits.
  if (state.signup_trial) return false;
  if (state.plan_comp) return false;
  if (state.has_active_subscription) return false;
  return (state.plan?.family ?? 'free') === 'free';
}

export function FreeGrantNotice({ state, className }: { state: AccountState | null | undefined; className?: string }) {
  if (!showsFreeGrantNotice(state)) return null;
  // The person's first workspace, made while the signup trial was on: it never
  // had Free credits, so the "first workspace only" rule does not explain it.
  if (state?.credits?.free_grant?.here) return <FreeGrantLine here className={className} />;
  const claimedId = state?.credits?.free_grant?.claimed_workspace_id ?? null;
  // The workspace read needs a query client: only a line that names a
  // workspace mounts it, so a presentational view of any other plan does not.
  return claimedId ? (
    <NamedFreeGrantLine state={state} workspaceId={claimedId} className={className} />
  ) : (
    <FreeGrantLine className={className} />
  );
}

function NamedFreeGrantLine({
  state,
  workspaceId,
  className,
}: {
  state: AccountState | null | undefined;
  workspaceId: string;
  className?: string;
}) {
  const t = useTranslations('signupTrial');
  const claimed = useWorkspace(workspaceId);
  const { data: claimedState } = useAccountState({ accountId: workspaceId });
  const trial = useSignupTrialOffer(state);
  if (trial?.href) {
    return (
      <p className={cn('text-muted-foreground text-xs text-pretty', className)} data-testid="free-grant-notice">
        {trial.line}{' '}
        <Link href={trial.href} className="text-foreground underline underline-offset-2">
          {t('startAction')}
        </Link>
      </p>
    );
  }
  const eligible = claimedState?.credits.free_grant?.eligible;
  if (eligible === false) return <FreeGrantLine here className={className} />;
  return <FreeGrantLine name={eligible ? claimed.data?.name?.trim() : null} className={className} />;
}

function FreeGrantLine({ name, here, className }: { name?: string | null; here?: boolean; className?: string }) {
  const t = useTranslations('billing.freeGrant');
  return (
    <p className={cn('text-muted-foreground text-xs text-pretty', className)} data-testid="free-grant-notice">
      {here ? t('here') : name ? t('elsewhere', { workspace: name }) : t('firstOnly')} {t('action')}
    </p>
  );
}
