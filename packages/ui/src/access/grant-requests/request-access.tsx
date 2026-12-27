'use client';

/**
 * "Request access" beside a refusal a grant can fix. It reads the ask the
 * refused call carries (`requestAccessOf(error)`) and renders nothing when
 * there is none: a people-only action, a ceiling, any other error. A host that
 * knows the ask without an error (an App the list marks as not openable)
 * passes it as `request`. After the ask, it says who decides.
 */

import { requestAccessOf, type RequestAccessInput } from '@kortix/sdk';
import { useRequestAccess } from '@kortix/sdk/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';

export function RequestAccess({
  workspaceId,
  error,
  request,
  className,
}: {
  workspaceId: string;
  /** The refused call's error. Its `request_access` names what to ask for. */
  error?: unknown;
  /** The ask, when the host knows it without an error. `error` wins. */
  request?: RequestAccessInput | null;
  className?: string;
}) {
  const t = useTranslations('grantRequests.request');
  const ask = requestAccessOf(error) ?? request ?? null;
  const send = useRequestAccess(workspaceId);
  const [reason, setReason] = useState('');

  if (!ask) return null;

  if (send.isSuccess) {
    return (
      <p className={cn('text-muted-foreground text-xs', className)} role="status" data-testid="request-access-sent">
        {t('sent')}
      </p>
    );
  }

  return (
    <form
      className={cn('flex w-full max-w-sm flex-col gap-2', className)}
      data-testid="request-access"
      onSubmit={(event) => {
        event.preventDefault();
        send.mutate({ ...ask, reason: reason.trim() || undefined });
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          aria-label={t('reason')}
          placeholder={t('reason')}
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
          disabled={send.isPending}
        />
        <Button type="submit" disabled={send.isPending} className="shrink-0">
          {t('button')}
        </Button>
      </div>
      {send.isError ? (
        <p role="alert" className="text-destructive text-xs">
          {send.error instanceof Error && send.error.message ? send.error.message : t('failed')}
        </p>
      ) : null}
    </form>
  );
}
