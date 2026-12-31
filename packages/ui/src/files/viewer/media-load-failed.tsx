'use client';

import { FileXIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { UiLink } from '../../providers/ui-provider';
import { useFileAction } from '../actions/file-action';
import { downloadTarget, type FileTarget } from '../actions/file-operations';

/** A video or audio file that did not load (`MediaStreamResult.error`): why, and what still works. The file itself is fine. */
export function MediaLoadFailed({ target, error, onRetry }: { target: FileTarget; error: string; onRetry?: () => void }) {
  const t = useTranslations('fileActions');
  const tImage = useTranslations('imageGen');
  const run = useFileAction();
  return (
    <div role="alert" className="flex h-full min-h-40 flex-col items-center justify-center gap-3 p-8 text-center">
      <FileXIcon aria-hidden className="text-muted-foreground size-6" />
      <p className="text-muted-foreground max-w-sm text-sm">{error}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant="outline" onClick={onRetry}>
          {tImage('tryAgain')}
        </Button>
        <Button type="button" variant="outline" onClick={() => run(() => downloadTarget(target))}>
          {t('download')}
        </Button>
        {target.driveLink ? (
          <Button asChild variant="outline">
            <UiLink href={target.driveLink}>{t('openInDrive')}</UiLink>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
