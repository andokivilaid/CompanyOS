'use client';

import type { AccountState } from '@kortix/sdk';
import { formatCredits } from '@kortix/shared';
import { Button } from '@kortix/ui/button';
import { formatWholeUsd } from '@kortix/ui/internal/billing/compute-pricing';
import Loading from '@kortix/ui/loading';
import { Modal, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { errorToast } from '@kortix/ui/toast';
import { type ReactNode, useState } from 'react';

import { openSignupTrialCheckout } from '@/features/billing/signup-trial';
import { useLocale, useTranslations } from '@/i18n/use-translations';

export type SignupTrialTerms = NonNullable<AccountState['signup_trial']>;

/** The trial's terms as the copy reads them: days, credits and the monthly price after it. */
export function useSignupTrialCopyValues(terms: SignupTrialTerms) {
  const locale = useLocale();
  return {
    days: terms.days,
    credits: formatCredits(terms.credits, { locale }),
    price: formatWholeUsd(terms.monthly_usd, locale),
  };
}

/**
 * The billing modal of a workspace that may still start the signup trial
 * (`signup_trial` in the account state, KRTX-5516). With the trial on, a new
 * account's first workspace gets no Free credits, so the card-backed trial is
 * the way in: it leads instead of a paid plan. One action, the trial Checkout;
 * the Checkout's return is `SignupTrialReturnWatcher`.
 */
export function SignupTrialModal({
  open,
  onOpenChange,
  terms,
  projectId,
  accountId,
  onStart,
  exitConfirmation,
  overlayClassName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  terms: SignupTrialTerms;
  /** The workspace the Checkout returns to. */
  projectId: string;
  accountId: string;
  /** Called before the Checkout opens (analytics). */
  onStart: () => void;
  exitConfirmation?: ReactNode;
  overlayClassName?: string;
}) {
  const t = useTranslations('signupTrial');
  const values = useSignupTrialCopyValues(terms);
  const [pending, setPending] = useState(false);

  const start = async () => {
    onStart();
    setPending(true);
    const opened = await openSignupTrialCheckout(projectId, accountId).catch(() => false);
    if (opened) return;
    setPending(false);
    errorToast(t('offerFailed'));
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="gap-0 space-y-0 p-0 lg:max-w-md" data-testid="signup-trial-offer" overlayClassName={overlayClassName}>
        <ModalHeader className="gap-1.5 px-6 pt-6 pb-6">
          <ModalTitle className="pr-8 text-lg font-medium tracking-tight">{t('offerTitle', values)}</ModalTitle>
          <ModalDescription className="text-sm text-pretty">{t('offerDescription', values)}</ModalDescription>
        </ModalHeader>
        <div className="px-6 pb-6">
          <Button
            type="button"
            size="lg"
            className="w-full gap-1.5 motion-safe:active:scale-[0.96]"
            disabled={pending}
            aria-busy={pending}
            onClick={() => void start()}
          >
            {pending ? <Loading className="size-4 shrink-0" /> : null}
            {t('startAction')}
          </Button>
        </div>
        {exitConfirmation}
      </ModalContent>
    </Modal>
  );
}
