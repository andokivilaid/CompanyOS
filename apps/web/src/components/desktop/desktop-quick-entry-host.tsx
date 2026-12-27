'use client';

import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import dynamic from 'next/dynamic';
import { useSyncExternalStore } from 'react';

const DesktopQuickEntry = dynamic(
  () => import('./desktop-quick-entry').then((mod) => mod.DesktopQuickEntry),
  { ssr: false },
);

const noopSubscribe = () => () => {};

/**
 * Only downloads and mounts `DesktopQuickEntry` inside the Electron desktop
 * shell. Web visitors never pay for the quick-entry composer or session helpers.
 */
export function DesktopQuickEntryHost() {
  const desktop = useSyncExternalStore(noopSubscribe, isDesktop, () => false);
  return desktop ? <DesktopQuickEntry /> : null;
}
