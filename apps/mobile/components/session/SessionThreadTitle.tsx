/**
 * SessionThreadTitle — the floating thread header's centred title, sitting
 * between the hamburger and the right-side controls (`FloatingMenuButton`'s
 * `title` slot, `SessionPage.tsx`). The session name only: no status or time
 * line under it (Jay, 2026-09-23).
 *
 * Title: 17pt `font-roobert-medium`, one line, truncates. Tap opens the
 * session's rename flow — the SAME flow the "···" sheet's Rename row opens
 * (`SessionActionsSheet` → `SessionRenameForm`), never a second
 * implementation. `onPress` is omitted while that flow has nowhere to go yet
 * (no project session resolved) — the same guard `ProjectHeaderActions`'s
 * `···` already uses (`ProjectScreen.tsx`'s `activeProjectSession`).
 */

import type { ReactNode } from 'react';
import { View } from 'react-native';

import { PressableSurface } from '@/components/kortix/pressable-surface';
import { Text } from '@/components/ui/text';
import { HEADER_TITLE_MAX_FONT_SCALE } from '@/lib/ui/font-scale';

interface SessionThreadTitleProps {
  title: string;
  /** Opens the rename flow. Omit to disable the tap (title reads inert). */
  onPress?: () => void;
  /** A mark before the title on its line: a Bot's pixel mark in a Bot chat. */
  leading?: ReactNode;
}

/**
 * A `PressableSurface`, not a `Button`: the title is a text tap target, not a
 * button shape, and a Button takes no size or padding classes. It is as wide
 * as its text (`FloatingMenuButton` centres and shrinks it) and dims while
 * pressed.
 */
export function SessionThreadTitle({ title, onPress, leading }: SessionThreadTitleProps) {
  return (
    <PressableSurface
      disabled={!onPress}
      onPress={onPress}
      hitSlop={{ top: 10, bottom: 10 }}
      accessibilityRole={onPress ? 'button' : 'header'}
      accessibilityLabel={title}
      accessibilityHint={onPress ? 'Opens rename' : undefined}
      // Content width, not `flex-1`: `FloatingMenuButton` sizes and centres
      // it, and shrinks it so the title truncates. 40pt tall: the header row.
      className="min-h-10 justify-center"
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      {leading ? (
        <View className="flex-row items-center justify-center gap-2">
          <View pointerEvents="none">{leading}</View>
          <Text className="shrink font-roobert-medium text-base text-foreground" numberOfLines={1} maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE}>
            {title}
          </Text>
        </View>
      ) : (
        <Text className="text-center font-roobert-medium text-base text-foreground" numberOfLines={1} maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE}>
          {title}
        </Text>
      )}
    </PressableSurface>
  );
}
