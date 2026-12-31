'use client';

import { HardDrivesIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { UiLink } from '../../providers/ui-provider';

/** Opens the file in Drive, in its own folder (`useDriveLink`). Nothing for a file that is not there. */
export function OpenInDrive({
  href,
  variant,
  className,
}: {
  href?: string | null;
  variant: 'secondary' | 'ghost';
  className?: string;
}) {
  const label = useTranslations('fileActions')('openInDrive');
  if (!href) return null;
  return (
    <Hint label={label} side="bottom">
      <Button asChild variant={variant} size="icon" className={cn('active:scale-[0.96]', className)}>
        <UiLink href={href} aria-label={label}>
          <HardDrivesIcon className="size-4" />
        </UiLink>
      </Button>
    </Hint>
  );
}
