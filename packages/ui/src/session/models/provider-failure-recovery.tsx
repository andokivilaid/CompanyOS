'use client';

import { ArrowCounterClockwiseIcon, TrashIcon } from '@phosphor-icons/react';
import { Copy } from '../../icons/copy';

import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import type { PendingSessionPrompt } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { adminPath } from '../../lib/routes';
import { UiLink as Link } from '../../providers/ui-provider';

interface ProviderFailureRecoveryProps {
  pendingPrompt: PendingSessionPrompt | null;
  /** The session has run before: the prompt that would start it is not what this card recovers. */
  established?: boolean;
  /** Set when the cause is fixed in this project's Git settings: leads with a link there. */
  gitSettingsProjectId?: string;
  isRetrying: boolean;
  onRetry: () => void;
  onCopy: () => void;
  onDelete: () => void;
}

/** One recovery surface for every terminal sandbox-provider failure. */
export function ProviderFailureRecovery({
  pendingPrompt,
  established = false,
  gitSettingsProjectId,
  isRetrying,
  onRetry,
  onCopy,
  onDelete,
}: ProviderFailureRecoveryProps) {
  const t = useTranslations('sessionUi.providerRecovery');
  const tRepository = useTranslations('repositoryDisconnected');
  const attachmentNames = pendingPrompt?.attachment_names ?? [];

  return (
    <div className="flex w-full max-w-md flex-col items-center gap-3">
      {established ? null : pendingPrompt ? (
        <div className="border-border bg-muted/40 w-full rounded-lg border px-3 py-2.5 text-left">
          <p className="text-muted-foreground mb-1 text-xs font-medium">{t('savedPrompt')}</p>
          {pendingPrompt.text ? (
            <p className="text-foreground max-h-40 overflow-y-auto text-xs leading-relaxed wrap-break-word whitespace-pre-wrap">
              {pendingPrompt.text}
            </p>
          ) : (
            <p className="text-muted-foreground text-xs">{t('noText')}</p>
          )}
          {attachmentNames.length > 0 ? (
            <div className="border-border mt-2 border-t pt-2">
              <p className="text-muted-foreground mb-1 text-xs font-medium">
                {t('attachments', { count: attachmentNames.length })}
              </p>
              <ul className="text-muted-foreground space-y-0.5 text-xs">
                {attachmentNames.map((name, index) => (
                  <li key={`${name}-${index}`} className="break-all">
                    {name}
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground mt-1 text-xs">{t('reattach')}</p>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">{t('unavailable')}</p>
      )}

      <div className="flex flex-wrap items-center justify-center gap-2">
        {gitSettingsProjectId ? (
          <Button asChild>
            <Link href={adminPath(gitSettingsProjectId, 'git')}>{tRepository('openSettings')}</Link>
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          onClick={onRetry}
          disabled={isRetrying}
          aria-busy={isRetrying}
        >
          {isRetrying ? (
            <Loading className="size-3.5 shrink-0" />
          ) : (
            <ArrowCounterClockwiseIcon className="size-3.5 shrink-0" />
          )}
          {isRetrying ? t('retrying') : t('retry')}
        </Button>
        {established ? null : (
          <Button type="button" variant="outline" onClick={onCopy} disabled={!pendingPrompt?.text}>
            <Copy className="size-3.5 shrink-0" />
            {t('copy')}
          </Button>
        )}
        <Button type="button" variant="destructive" onClick={onDelete}>
          <TrashIcon className="size-3.5 shrink-0" />
          {t('delete')}
        </Button>
      </div>
    </div>
  );
}
