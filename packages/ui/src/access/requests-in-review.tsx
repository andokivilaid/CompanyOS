'use client';

/**
 * Where settings used to decide access requests: how many wait, and the way to
 * Review, the one place that decides them. Renders nothing while none waits.
 */

import { useNeedsYou } from '@kortix/sdk/react';

import { requestIdOf } from '../customize/sections/view/access-request-rows';
import { useTranslations } from '../i18n';
import { reviewHref } from '../internal/lib/capability-tab-routes';
import { cn } from '../lib/utils';
import { Button } from '../primitives/button';
import { UiLink } from '../providers/ui-provider';

export function RequestsInReview({ workspaceId, className }: { workspaceId: string; className?: string }) {
  const t = useTranslations('grantRequests');
  const { data } = useNeedsYou(workspaceId);
  const waiting = (data?.items ?? []).map(requestIdOf).filter((id) => id !== null);
  const href = reviewHref(workspaceId);
  if (waiting.length === 0 || !href) return null;
  return (
    <div className={cn('flex items-center justify-between gap-3', className)} data-testid="requests-in-review">
      <p className="text-sm">{t('inReview', { count: waiting.length })}</p>
      <Button asChild variant="outline">
        <UiLink href={`${href}?${new URLSearchParams({ id: waiting[0]! })}`}>{t('openReview')}</UiLink>
      </Button>
    </div>
  );
}
