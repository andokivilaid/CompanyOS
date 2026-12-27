'use client';

import { startEmbeddedSignupTrial } from '@kortix/sdk';
import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { Skeleton } from '@kortix/ui/skeleton';
import { errorToast } from '@kortix/ui/toast';
import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';

import { openSignupTrialCheckout, trialReturnUrls } from '@/features/billing/signup-trial';
import { type SignupTrialTerms, useSignupTrialCopyValues } from '@/features/billing/signup-trial-offer';
import { useFormatter, useLocale, useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';

import { openTrialCheckout, trialAppearance, type TrialCheckout } from './trial-payment';

/** The day the trial ends and the first payment is due. */
export function useTrialEnd(days: number): string {
  const format = useFormatter();
  const [end] = useState(() => new Date(Date.now() + days * 86_400_000));
  return format.dateTime(end, { month: 'short', day: 'numeric' });
}

/**
 * The trial's terms and its card form, in the chat. Stripe holds the card.
 * When the form cannot show (Stripe.js blocked, an older API), the button
 * opens Stripe's own page instead. `onUnavailable`: the API has no trial for
 * this workspace.
 */
export function TrialCard({
  terms,
  projectId,
  accountId,
  onShown,
  onStarted,
  onUnavailable,
  onFailed,
}: {
  terms: SignupTrialTerms;
  projectId: string;
  accountId: string;
  /** The form, or the button that replaces it, is up. */
  onShown: () => void;
  onStarted: () => void;
  onUnavailable: () => void;
  onFailed: (reason: 'load' | 'declined') => void;
}) {
  const t = useTranslations('signupChat.trial');
  const tTrial = useTranslations('signupTrial');
  const values = useSignupTrialCopyValues(terms);
  const end = useTrialEnd(terms.days);
  const locale = useLocale();
  const { resolvedTheme } = useTheme();
  const cardRef = useRef<HTMLDivElement>(null);
  const walletRef = useRef<HTMLDivElement>(null);
  const [checkout, setCheckout] = useState<TrialCheckout | null>(null);
  const [form, setForm] = useState<'loading' | 'ready' | 'hosted'>('loading');
  const [wallets, setWallets] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  const handlers = useRef({ onShown, onStarted, onUnavailable, onFailed });
  handlers.current = { onShown, onStarted, onUnavailable, onFailed };

  const confirm = async (session: TrialCheckout, wallet?: unknown) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const result = await session
      .confirm({ redirect: 'if_required', ...(wallet ? { expressCheckoutConfirmEvent: wallet } : {}) })
      .catch(() => ({ type: 'error' as const, error: {} as { message?: string } }));
    if (result.type === 'success') {
      handlers.current.onStarted();
      return;
    }
    busy.current = false;
    setPending(false);
    setError(result.error.message ?? t('declined'));
    handlers.current.onFailed('declined');
  };
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;

  useEffect(() => {
    let live = true;
    let elements: Array<{ destroy: () => void }> = [];
    const fail = () => {
      if (!live) return;
      setForm('hosted');
      handlers.current.onFailed('load');
    };
    void (async () => {
      try {
        const { successUrl: returnUrl } = trialReturnUrls(projectId, accountId);
        const started = await startEmbeddedSignupTrial({ accountId, returnUrl, locale });
        if (!live) return;
        if (started.status !== 'checkout_created') return handlers.current.onUnavailable();
        const session = await openTrialCheckout(started.client_secret);
        if (!live || !cardRef.current || !walletRef.current) return;
        const payment = session.createPaymentElement({ layout: 'tabs', wallets: { applePay: 'never', googlePay: 'never' } });
        const express = session.createExpressCheckoutElement({ buttonHeight: 40, paymentMethods: { link: 'never', amazonPay: 'never' } });
        elements = [payment, express];
        payment.on('ready', () => live && setForm('ready'));
        payment.on('loaderror', () => live && fail());
        express.on('ready', (event: { availablePaymentMethods?: object }) => live && setWallets(Boolean(event.availablePaymentMethods)));
        express.on('confirm', (event: unknown) => void confirmRef.current(session, event));
        payment.mount(cardRef.current);
        express.mount(walletRef.current);
        setCheckout(session);
      } catch {
        fail();
      }
    })();
    return () => {
      live = false;
      for (const element of elements) element.destroy();
    };
  }, [accountId, projectId, locale]);

  useEffect(() => {
    if (form !== 'loading') handlers.current.onShown();
  }, [form]);

  useEffect(() => {
    checkout?.changeAppearance(trialAppearance());
  }, [checkout, resolvedTheme]);

  const openHosted = async () => {
    setPending(true);
    const opened = await openSignupTrialCheckout(projectId, accountId).catch(() => false);
    if (opened) return;
    setPending(false);
    errorToast(tTrial('offerFailed'));
  };

  return (
    <section className="animate-in fade-in-0 rounded-2xl border p-5" aria-labelledby="signup-chat-trial" data-testid="signup-chat-trial" data-form={form}>
      <h2 id="signup-chat-trial" className="text-lg font-medium tracking-tight">
        {tTrial('offerTitle', values)}
      </h2>
      <ol className="mt-4 flex flex-col text-sm">
        {[
          { when: t('today'), what: t('todayTerms', values), last: false },
          { when: end, what: t('laterTerms', values), last: true },
        ].map(({ when, what, last }) => (
          <li key={when} className="grid grid-cols-[0.75rem_4.5rem_1fr] gap-x-3">
            <span className="flex flex-col items-center" aria-hidden>
              <span className={cn('border-foreground mt-1.5 size-2.5 shrink-0 rounded-full border', !last && 'bg-foreground')} />
              {last ? null : <span className="bg-border -mb-1.5 w-px flex-1" />}
            </span>
            <span className="font-medium">{when}</span>
            <span className={cn('text-muted-foreground', !last && 'pb-3')}>{what}</span>
          </li>
        ))}
      </ol>

      {form === 'hosted' ? null : (
        <div className="mt-5 flex flex-col">
          <div ref={walletRef} className={cn(wallets ? 'mb-4' : 'h-0 overflow-hidden')} />
          {wallets ? (
            <div className="text-muted-foreground mb-4 flex items-center gap-3 text-xs">
              <span className="bg-border h-px flex-1" />
              {t('orCard')}
              <span className="bg-border h-px flex-1" />
            </div>
          ) : null}
          <div className="relative min-h-36">
            <div ref={cardRef} />
            {form === 'loading' ? (
              <div className="absolute inset-0 flex flex-col gap-3" role="status" aria-label={t('loading')}>
                <Skeleton className="h-14 w-full" />
                <div className="grid grid-cols-2 gap-3">
                  <Skeleton className="h-14" />
                  <Skeleton className="h-14" />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {error ? (
        <p role="alert" className="text-destructive mt-3 text-sm">
          {error}
        </p>
      ) : null}
      <Button
        type="button"
        size="lg"
        className="mt-4 w-full"
        disabled={pending || form === 'loading'}
        aria-busy={pending}
        onClick={() => (form === 'hosted' ? void openHosted() : checkout ? void confirm(checkout) : undefined)}
      >
        {pending ? <Loading className="size-4 shrink-0" /> : null}
        {pending && form !== 'hosted' ? t('starting') : tTrial('startAction')}
      </Button>
      <p className="text-muted-foreground mt-3 text-center text-xs text-balance">{t('note', { date: end })}</p>
    </section>
  );
}
