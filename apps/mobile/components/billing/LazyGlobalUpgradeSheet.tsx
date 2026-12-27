import * as React from 'react';
import { useUpgradeSheetStore } from '@/stores/upgrade-sheet-store';

/**
 * Mounts `GlobalUpgradeSheet` on its first open, not at app start, so its
 * module graph stays out of the first frame. Once mounted it stays mounted:
 * later opens and closes run through the real sheet unchanged. The first open
 * still animates: `useSheetOpenMove` presents one frame after the mount.
 */
export function LazyGlobalUpgradeSheet() {
  const isOpen = useUpgradeSheetStore((s) => s.isOpen);
  const [mounted, setMounted] = React.useState(isOpen);
  if (isOpen && !mounted) setMounted(true);
  if (!mounted) return null;
  const { GlobalUpgradeSheet } =
    require('@/components/billing/GlobalUpgradeSheet') as typeof import('@/components/billing/GlobalUpgradeSheet');
  return <GlobalUpgradeSheet />;
}
