/**
 * BackButton — the "Go back" chevron of `SettingsHeader` and `PageHeader`
 * (every settings page and pushed project sub-page). CloseButton — the same
 * circle with an × that closes a page sheet (`SettingsHeader onClose`, the
 * Settings sheet).
 *
 * iOS 26+ (Jay, 2026-10-20): a ghost 44pt icon button (`header-button.ts`) on the system
 * Liquid Glass (`GlassButtons`), the same as the hamburger (`MenuButton`). Elsewhere:
 * `PlatformButton` as before (the native SwiftUI `secondary` circle on older
 * iOS, the design-system secondary button on Android).
 */

import type * as React from 'react';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, LIQUID_GLASS_AVAILABLE } from '@/components/kortix/liquid-glass';
import { PlatformButton } from '@/components/kortix/platform-button';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { CaretLeftIcon, XIcon, type AppIcon } from '@/lib/icons';

export function BackButton({ onPress }: { onPress: () => void }) {
  return (
    <HeaderCircleButton
      icon={CaretLeftIcon}
      systemImage="chevron.left"
      accessibilityLabel="Go back"
      onPress={onPress}
    />
  );
}

export function CloseButton({ onPress, accessibilityLabel = 'Close' }: { onPress: () => void; accessibilityLabel?: string }) {
  return <HeaderCircleButton icon={XIcon} systemImage="xmark" accessibilityLabel={accessibilityLabel} onPress={onPress} />;
}

function HeaderCircleButton({
  icon,
  systemImage,
  accessibilityLabel,
  onPress,
}: {
  icon: AppIcon;
  systemImage: React.ComponentProps<typeof PlatformButton>['systemImage'];
  accessibilityLabel: string;
  onPress: () => void;
}) {
  if (!LIQUID_GLASS_AVAILABLE) {
    return (
      <PlatformButton
        systemImage={systemImage}
        icon={icon}
        fallbackVariant="secondary"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
      />
    );
  }
  return (
    <GlassButtons>
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
        <Icon as={icon} size={HEADER_ICON_SIZE} className="text-foreground" />
      </Button>
    </GlassButtons>
  );
}
