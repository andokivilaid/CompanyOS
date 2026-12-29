'use client';

import { ArrowClockwiseIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { desktopHasFiles, getDesktopUpdate, installDesktopUpdate, type DesktopUpdate } from '../../../internal/lib/desktop';
import { SidebarMenuButton, SidebarMenuItem } from '../../../primitives/sidebar';

/**
 * "Restart to update", in the sidebar while a desktop update waits. It stays
 * until the person takes it, so no dialog has to interrupt them. Nothing in a
 * browser, or in a desktop app that still opens its dialog.
 */
export function DesktopUpdateRow() {
  const t = useTranslations('desktopApp');
  const [update, setUpdate] = useState<DesktopUpdate | null>(null);
  useEffect(() => {
    if (!desktopHasFiles()) return;
    void getDesktopUpdate().then(setUpdate);
    const onUpdate = (event: Event) => setUpdate(JSON.parse((event as CustomEvent<string>).detail) as DesktopUpdate);
    window.addEventListener('kortix-desktop-update', onUpdate);
    return () => window.removeEventListener('kortix-desktop-update', onUpdate);
  }, []);
  if (!update?.ready) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" onClick={() => void installDesktopUpdate()} title={update.version ?? undefined}>
        <ArrowClockwiseIcon />
        <span className="truncate">{t('restartToUpdate')}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
