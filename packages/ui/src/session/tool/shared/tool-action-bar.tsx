'use client';

import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { cn } from '../../../lib/utils';
import { OpenInDrive } from '../../../files/actions/open-in-drive';
import { useTranslations } from '../../../i18n';
import { UiLink } from '../../../providers/ui-provider';
import { ArrowClockwiseIcon, DotsThreeIcon, HardDrivesIcon, type Icon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

export function ToolActionBar({
  compact,
  loading,
  refreshLabel,
  menuLabel,
  onRefresh,
  secondaryLabel,
  secondaryIcon: SecondaryIcon,
  onSecondary,
  secondaryDisabled,
  secondaryDisabledClassName,
  secondaryIconClassName,
  refreshButtonClassName,
  secondaryButtonClassName,
  driveLink,
  primary,
}: {
  compact: boolean;
  loading: boolean;
  refreshLabel: string;
  menuLabel: string;
  onRefresh: () => void;
  secondaryLabel: string;
  secondaryIcon: Icon;
  onSecondary: () => void;
  secondaryDisabled?: boolean;
  secondaryDisabledClassName?: string;
  /** The secondary icon's size class. Sized per caller; never derived from
   *  a styling className prop, which callers pass only when they have styles
   *  to add. */
  secondaryIconClassName?: string;
  refreshButtonClassName?: string;
  secondaryButtonClassName?: string;
  /** The shown file in the Drive page. Null: it is not in Drive. */
  driveLink?: string | null;
  primary: ReactNode;
}) {
  const t = useTranslations('fileActions');
  return (
    <div className="flex shrink-0 items-center gap-1">
      {compact ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              aria-label={menuLabel}
              className="active:scale-[0.96]"
            >
              <DotsThreeIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem onSelect={onRefresh}>
              {loading ? <Loading /> : <ArrowClockwiseIcon />}
              {refreshLabel}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={secondaryDisabled} onSelect={onSecondary}>
              <SecondaryIcon />
              {secondaryLabel}
            </DropdownMenuItem>
            {driveLink ? (
              <DropdownMenuItem asChild>
                <UiLink href={driveLink}>
                  <HardDrivesIcon />
                  {t('openInDrive')}
                </UiLink>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // Refresh and the secondary action are one secondary group; `primary`
        // is a real primary, so it stands outside it.
        <ButtonGroup>
          <Hint label={refreshLabel} side="top">
            <Button
              variant="secondary"
              size="icon"
              type="button"
              onClick={onRefresh}
              aria-label={refreshLabel}
              className={refreshButtonClassName}
            >
              {loading ? <Loading /> : <ArrowClockwiseIcon className="size-4" />}
            </Button>
          </Hint>
          <Hint label={secondaryLabel} side="top">
            <Button
              variant="secondary"
              size="icon"
              type="button"
              onClick={onSecondary}
              disabled={secondaryDisabled}
              aria-label={secondaryLabel}
              className={cn(
                secondaryButtonClassName,
                secondaryDisabled && secondaryDisabledClassName,
              )}
            >
              <SecondaryIcon className={secondaryIconClassName} />
            </Button>
          </Hint>
          <OpenInDrive href={driveLink} variant="secondary" />
        </ButtonGroup>
      )}
      {primary}
    </div>
  );
}
