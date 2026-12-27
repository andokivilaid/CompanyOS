'use client';

import { Alert as BannerAlert, AlertMedia as BannerAlertMedia, AlertTitle as BannerAlertTitle } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { StepHeader } from '@kortix/ui/internal/auth/auth-primitives';
import { ApiError, launchConnectionOAuth2Authorization } from '@kortix/sdk';
import { WarningIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from '@/i18n/use-translations';

/** Why a launch did not reach the provider. */
export type ConnectorSignInLaunchFailure =
  | { kind: 'expired' }
  | { kind: 'forbidden' }
  | { kind: 'failed'; message: string | null };

function launchFailure(error: unknown): ConnectorSignInLaunchFailure {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status === 400) return { kind: 'expired' };
  if (status === 403 || status === 404) return { kind: 'forbidden' };
  return { kind: 'failed', message: error instanceof Error ? error.message : null };
}

/**
 * Binds a connector sign-in to this browser, then sends it to the provider.
 * The launch call sets the binding cookie (`credentials: 'include'`) and
 * answers the provider URL; the OAuth callback completes only in a browser
 * that holds that cookie. The call runs once per page load.
 */
export function ConnectorSignInLaunch({
  workspaceId,
  connectionId,
  ticket,
}: {
  workspaceId: string | null;
  connectionId: string | null;
  ticket: string | null;
}) {
  const [failure, setFailure] = useState<ConnectorSignInLaunchFailure | null>(null);
  const launched = useRef(false);

  useEffect(() => {
    if (launched.current || !workspaceId || !connectionId || !ticket) return;
    launched.current = true;
    launchConnectionOAuth2Authorization(workspaceId, connectionId, ticket)
      .then((started) => window.location.replace(started.authorization_url))
      .catch((error: unknown) => setFailure(launchFailure(error)));
  }, [workspaceId, connectionId, ticket]);

  // A link without its parameters is a link cut short: the same page as an expired one.
  const incomplete = !workspaceId || !connectionId || !ticket;
  return <ConnectorSignInLaunchView failure={incomplete ? { kind: 'expired' } : failure} />;
}

/** Stateless, so a harness can render every state side by side. */
export function ConnectorSignInLaunchView({ failure }: { failure: ConnectorSignInLaunchFailure | null }) {
  const t = useTranslations('connectSignIn');

  if (!failure) {
    return (
      <div data-testid="connector-sign-in-launch" data-state="launching" className="space-y-4">
        <StepHeader title={t('launchTitle')} />
        <Loading className="size-5" />
      </div>
    );
  }

  const title =
    failure.kind === 'expired'
      ? t('doneExpiredTitle')
      : failure.kind === 'forbidden'
        ? t('launchForbiddenTitle')
        : t('launchFailedTitle');
  const description =
    failure.kind === 'expired'
      ? t('doneExpiredDescription')
      : failure.kind === 'forbidden'
        ? t('launchForbiddenDescription')
        : t('launchFailedDescription');

  return (
    <div data-testid="connector-sign-in-launch" data-state={failure.kind} className="space-y-4">
      <StepHeader title={title} description={description} />
      {failure.kind === 'failed' && failure.message ? (
        <BannerAlert variant="destructive">
          <BannerAlertMedia>
            <WarningIcon weight="fill" />
          </BannerAlertMedia>
          <BannerAlertTitle>{failure.message}</BannerAlertTitle>
        </BannerAlert>
      ) : null}
      <Button asChild variant="outline" className="w-full">
        <Link href="/">{t('doneOpenKortix')}</Link>
      </Button>
    </div>
  );
}
