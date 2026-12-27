'use client';

import { useLocale, useTranslations } from '@/i18n/use-translations';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { openExternalRoute } from '@kortix/ui/internal/lib/desktop';

/** A separate tab keeps both exit choices available after contacting the team. */
export function BillingGateExitConfirmation({
  open,
  onContinue,
  onLeave,
}: {
  open: boolean;
  onContinue: () => void;
  onLeave: () => void;
}) {
  const t = useTranslations('billing.credits.exit');
  const locale = useLocale();
  const contactUrl = locale === 'en' ? '/contact' : `/${locale}/contact`;

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => !next && onContinue()}
      title={t('title')}
      description={
        <div className="space-y-3">
          <p>{t('description')}</p>
          <a
            href={contactUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground text-xs underline underline-offset-4"
            onClick={(event) => {
              if (openExternalRoute(contactUrl)) event.preventDefault();
            }}
          >
            {t('contact')}
          </a>
        </div>
      }
      cancelLabel={t('continue')}
      confirmLabel={t('leave')}
      onConfirm={onLeave}
    />
  );
}
