/**
 * NotificationsButton — the bell at the top right of project home. It opens
 * the Notifications page (`/projects/[id]/inbox`, KRTX-1742): the caller's
 * notifications across every project. It replaces the drawer's Notifications
 * row.
 *
 * The mirror of `MenuButton` on the row's other end: a ghost icon button
 * (`header-button.ts`: 44pt / 22pt icon on iOS, 40pt / 20pt on Android),
 * `-mr-2.5` so the glyph sits on the page's right padding edge,
 * 10pt hit slop. Unread: a `CountBadge tone="waiting"` on the top-right
 * corner (web's `NotificationBell`), on the page colour so the bell does not
 * show through its tint. Hidden at 0, `99+` above 99.
 */

import { View } from 'react-native';

import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { CountBadge } from '@/components/kortix/count-badge';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { BellIcon } from '@/lib/icons';

/** `besideButton`: another header button sits on its left, so the bell's touch area stops at its own edge. */
export function NotificationsButton({ unreadCount, onPress, besideButton = false }: { unreadCount: number; onPress: () => void; besideButton?: boolean }) {
  const glassy = useLiquidGlassAvailable();
  return (
    <View className={glassy ? 'relative' : 'relative -mr-2.5'}>
      <GlassButtons radius={HEADER_BUTTON_PT / 2}>
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className={glassy ? 'rounded-full bg-transparent' : 'rounded-full bg-background'}
          onPress={onPress}
          accessibilityLabel={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
          hitSlop={{ top: 10, bottom: 10, left: besideButton ? 0 : 10, right: 10 }}>
          <Icon as={BellIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
      </GlassButtons>
      {unreadCount > 0 ? (
        <View className="absolute -right-1 -top-1 rounded-full bg-background" pointerEvents="none">
          <CountBadge count={unreadCount} tone="waiting" className="rounded-full px-1.5" />
        </View>
      ) : null}
    </View>
  );
}
