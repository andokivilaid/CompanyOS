/**
 * NeedsYouButton — the tray at the top right of project home, beside the
 * Notifications bell, only while the project's `kortix_bot` flag is on
 * (ProjectScreen passes `onOpenNeedsYou` only then). It opens the Needs you
 * page (`/projects/[id]/needs-you`).
 *
 * The bell's shape (`NotificationsButton`): a ghost header icon button
 * (`header-button.ts`), the open count as a `CountBadge tone="waiting"` on
 * its top-right corner, on the page colour. At 0 the button stays, with no
 * count, as the bell does: the page is still reachable and says nothing
 * waits. The count is the open items of `useNeedsYou` (the query the drawer's
 * Bot counts read, one poll). It reads again each time home comes back on
 * screen, so a decision made in a thread shows at once.
 */

import * as React from 'react';
import { View } from 'react-native';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { useNeedsYou } from '@kortix/sdk/react';

import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { CountBadge } from '@/components/kortix/count-badge';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { TrayIcon } from '@/lib/icons';

export function NeedsYouButton({ projectId, onPress }: { projectId: string; onPress: () => void }) {
  const { t } = useTranslation();
  const glassy = useLiquidGlassAvailable();
  const isFocused = useIsFocused();
  const feed = useNeedsYou(projectId, { poll: isFocused });
  const count = feed.data?.items.length ?? 0;
  const wasFocused = React.useRef(isFocused);
  const refetch = feed.refetch;
  React.useEffect(() => {
    if (isFocused && !wasFocused.current) void refetch();
    wasFocused.current = isFocused;
  }, [isFocused, refetch]);
  return (
    <View className="relative">
      <GlassButtons radius={HEADER_BUTTON_PT / 2}>
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className={glassy ? 'rounded-full bg-transparent' : 'rounded-full bg-background'}
          onPress={onPress}
          accessibilityLabel={count > 0 ? t('bots.needsYou.buttonLabel', { count }) : t('bots.needsYou.title')}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 0 }}>
          <Icon as={TrayIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
      </GlassButtons>
      {count > 0 ? (
        <View className="absolute -right-1 -top-1 rounded-full bg-background" pointerEvents="none">
          <CountBadge count={count} tone="waiting" className="rounded-full px-1.5" />
        </View>
      ) : null}
    </View>
  );
}
