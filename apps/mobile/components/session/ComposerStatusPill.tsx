/**
 * ComposerStatusPill — the composer card's status bar, for a pill that sits
 * directly above the chat input. It draws the composer card, exactly
 * (`ComposerCard`, `components/kortix/composer-card.tsx`): the `px-4` edge,
 * the card as its row, the dot + label line on the composer's text inset, and
 * the composer's `secondary` `sm` action pills (Jay, 2026-09-23).
 *
 * `SandboxHealthPill` (unreachable computer) mounts it.
 */

import * as React from 'react';
import { Animated, View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { Icon } from '@/components/ui/icon';
import { ComposerCard } from '@/components/kortix/composer-card';
import type { AppIcon } from '@/lib/icons';

/** The composer's action pill: `secondary` `sm`, rounded-full, 14pt icon. */
export function ComposerStatusAction({
  icon,
  label,
  onPress,
}: {
  icon: AppIcon;
  label: string;
  onPress?: () => void;
}) {
  return (
    <Button
      variant="secondary"
      size="sm"
      className="rounded-full"
      onPress={onPress}>
      <Icon as={icon} size={14} />
      <Text>{label}</Text>
    </Button>
  );
}

interface ComposerStatusPillProps {
  /** The dot's fill: `THEME.accent[tone].*`, chosen by the pill's status tone. */
  dotColor: string;
  /** Ping-halo interpolations while the status pulses; absent draws a still dot. */
  ping?: {
    scale: Animated.AnimatedInterpolation<number>;
    opacity: Animated.AnimatedInterpolation<number>;
  };
  /** The status words, already the SDK's (`sessionConnectionLabel`). */
  label: React.ReactNode;
  /** Time since the status started, appended as `· <elapsed>`. */
  elapsed?: string | null;
  /** `ComposerStatusAction`s at the card's right edge. */
  actions?: React.ReactNode;
}

export function ComposerStatusPill({ dotColor, ping, label, elapsed, actions }: ComposerStatusPillProps) {
  const dot = { width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor };
  return (
    <View className="px-4 pb-2">
      <ComposerCard className="flex-row items-center gap-2">
        {/* Orange dot with ping halo. `px-2` in the row puts it on the
            composer's text inset (8pt card + 8pt input padding). */}
        <View className="flex-1 flex-row items-center gap-2 px-2">
          {ping ? (
            <View style={{ width: 8, height: 8, alignItems: 'center', justifyContent: 'center' }}>
              <Animated.View
                style={{
                  position: 'absolute',
                  ...dot,
                  opacity: ping.opacity,
                  transform: [{ scale: ping.scale }],
                }}
              />
              <View style={dot} />
            </View>
          ) : (
            <View style={dot} />
          )}
          <Text variant="muted" className="shrink" numberOfLines={1}>
            {label}
            {elapsed ? <Text variant="muted" className="opacity-60">{` · ${elapsed}`}</Text> : null}
          </Text>
        </View>
        {actions}
      </ComposerCard>
    </View>
  );
}
