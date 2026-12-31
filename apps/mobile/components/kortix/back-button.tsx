/**
 * BackButton — the "Go back" chevron of `SettingsHeader` and `PageHeader`
 * (every settings page and pushed project sub-page). CloseButton — the same
 * circle with an × that closes a page sheet (`SettingsHeader onClose`, the
 * Settings sheet).
 *
 * iOS 26+ (Jay, 2026-10-20): a ghost 44pt icon button (`header-button.ts`) on
 * the system Liquid Glass (`GlassButtons`), matching `MenuButton`,
 * `NotificationsButton`, and `NeedsYouButton`. Elsewhere (pre-iOS 26, Expo Go,
 * Reduce Transparency, Android): the same `HEADER_BUTTON_SIZE` (`icon-lg` 44pt
 * on iOS, `icon` 40pt on Android) `secondary` circle so header buttons never
 * mismatch in diameter across fallback surfaces.
 */

import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import * as liquidGlass from '@/components/kortix/liquid-glass';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { CaretLeftIcon, XIcon, type AppIcon } from '@/lib/icons';

const useGlass = () =>
  typeof liquidGlass.useLiquidGlassAvailable === 'function'
    ? liquidGlass.useLiquidGlassAvailable()
    : liquidGlass.LIQUID_GLASS_AVAILABLE;

export function BackButton({ onPress }: { onPress: () => void }) {
  return (
    <HeaderCircleButton
      icon={CaretLeftIcon}
      accessibilityLabel="Go back"
      onPress={onPress}
    />
  );
}

export function CloseButton({ onPress, accessibilityLabel = 'Close' }: { onPress: () => void; accessibilityLabel?: string }) {
  return <HeaderCircleButton icon={XIcon} accessibilityLabel={accessibilityLabel} onPress={onPress} />;
}

function HeaderCircleButton({
  icon,
  accessibilityLabel,
  onPress,
}: {
  icon: AppIcon;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  const glass = useGlass();
  const { GlassButtons } = liquidGlass;
  if (!glass) {
    return (
      <Button
        variant="secondary"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
        <Icon as={icon} size={HEADER_ICON_SIZE} className="text-foreground" />
      </Button>
    );
  }
  return (
    <GlassButtons radius={HEADER_BUTTON_PT / 2}>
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
