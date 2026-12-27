'use client';

import { GearSixIcon } from '@phosphor-icons/react';
import { memo } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { isWorkspaceSettingsPath, settingsSectionHref } from '../admin/simple-settings';

/**
 * The sidebar footer's Settings control (no icon rail):
 * the gear before Help, sized and styled as the Help trigger. It opens the
 * one settings page on General. It is current on any `/settings` or `/admin`
 * page; it names the place, not one page, so `aria-current` is `true`.
 */
export const SidebarSettingsButton = memo(function SidebarSettingsButton({
  projectId,
  onNavigate,
}: {
  projectId: string;
  /** Called after the click (mobile closes the sheet). */
  onNavigate?: () => void;
}) {
  const t = useTranslations('sidebar');
  const current = isWorkspaceSettingsPath(useUiPathname());
  return (
    <Hint side="top" label={t('settings')}>
      <Button
        asChild
        variant="ghost"
        size="icon"
        className={cn('text-muted-foreground hover:text-foreground shrink-0', current && 'text-foreground')}
      >
        <Link
          href={settingsSectionHref(projectId, 'general')}
          prefetch
          aria-label={t('settings')}
          aria-current={current ? 'true' : undefined}
          onClick={onNavigate}
        >
          <GearSixIcon />
        </Link>
      </Button>
    </Hint>
  );
});
