/**
 * ComposerAttachMenu — the composer's `+` pull-down menu (iOS 26 native style).
 *
 * - iOS (`IosAttachMenu`): the system Liquid Glass menu (SwiftUI `Menu`). It
 *   grows out of the `+`, over the corner of the input, and the rest of the
 *   input stays in place. Two things keep it so: the composer draws its glass
 *   behind the `+`, not around it, and nothing extends the keyboard's area up
 *   to the input (a `KeyboardGestureArea` offset does: the menu then floats
 *   above the input).
 *   Each action dismisses the keyboard and defers into `requestAnimationFrame`
 *   so `UIMenu` dismissal never races with native pickers or sheets.
 * - Android / fallback (no `ExpoUI`): the shared `AnchoredMenu`, drawn over the
 *   `+` from its corner, above the open keyboard.
 */
import * as React from 'react';
import { Keyboard } from 'react-native';
import { useColorScheme } from 'nativewind';

import { AnchoredMenu, MenuRow, MenuSeparator } from '@/components/kortix/anchored-menu';
import { useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
} from '@/components/kortix/native-menu-button';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import {
  CameraIcon,
  FileIcon,
  ImageIcon,
  PlusIcon,
  StackIcon,
} from '@/lib/icons';
import type { AttachSourceId } from '@/lib/session/attach-sources';
import { THEME, toHexColor, withAlpha } from '@/lib/utils/theme';
import { cn } from '@/lib/utils/utils';

const CONTROL_SIZE = 40;
const CONTROL_ICON_SIZE = 21;
const CONTROL_HIT_SLOP = 4;

function deferAfterMenuDismiss(action: () => void) {
  haptics.tap();
  Keyboard.dismiss();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(action);
  } else {
    action();
  }
}

export interface ComposerAttachMenuProps {
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  /** Override Liquid Glass styling (defaults to reactive `useLiquidGlassAvailable()`). */
  glassy?: boolean;
  /** Fires when the menu opens or closes: the composer keeps its card open under it. */
  onMenuOpenChange?: (open: boolean) => void;
  /** Points between the `+` and the edges of the input: the dropdown lines up with the input's corner. */
  menuInset?: number;
}

export const ComposerAttachMenu = React.memo(function ComposerAttachMenu({
  onPickSource,
  onRecentFiles,
  disabled = false,
  accessibilityLabel = 'Add photos or files',
  glassy,
  onMenuOpenChange,
  menuInset = 0,
}: ComposerAttachMenuProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const liquidGlass = useLiquidGlassAvailable();
  const isGlass = glassy ?? liquidGlass;

  if (NATIVE_MENU_AVAILABLE) {
    return (
      <IosAttachMenu
        isDark={isDark}
        isGlass={isGlass}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel}
        onPickSource={onPickSource}
        onRecentFiles={onRecentFiles}
      />
    );
  }

  return (
    <FallbackAttachMenu
      menuInset={menuInset}
      isDark={isDark}
      isGlass={isGlass}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      onPickSource={onPickSource}
      onRecentFiles={onRecentFiles}
      onMenuOpenChange={onMenuOpenChange}
    />
  );
});

function IosAttachMenu({
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  onPickSource,
  onRecentFiles,
}: {
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
}) {
  const colors = THEME[isDark ? 'dark' : 'light'];
  const circleFillHex = isGlass
    ? toHexColor(colors.foreground, isDark ? 0.13 : 0.08)
    : toHexColor(colors.secondary);

  const sections = React.useMemo<NativeMenuItem[][]>(() => {
    const primary: NativeMenuItem[] = [
      {
        type: 'action',
        title: 'Camera',
        systemImage: 'camera',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('camera')),
      },
      {
        type: 'action',
        title: 'Photos',
        systemImage: 'photo.on.rectangle',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('photos')),
      },
      {
        type: 'action',
        title: 'Files',
        systemImage: 'doc',
        onPress: () => deferAfterMenuDismiss(() => onPickSource('files')),
      },
    ];
    if (!onRecentFiles) return [primary];
    return [
      primary,
      [
        {
          type: 'action',
          title: 'Recent files',
          systemImage: 'square.stack',
          onPress: () => deferAfterMenuDismiss(onRecentFiles),
        },
      ],
    ];
  }, [onPickSource, onRecentFiles]);

  return (
    <NativeMenuButton
      systemImage="plus"
      menuOrder="fixed"
      size={CONTROL_SIZE}
      iconSize={CONTROL_ICON_SIZE}
      circleFillHex={circleFillHex}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      sections={sections}
    />
  );
}

/** Over the `+`, from its corner. The card keeps the input's open state while it is up. */
function FallbackAttachMenu({
  menuInset,
  isDark,
  isGlass,
  disabled,
  accessibilityLabel,
  onPickSource,
  onRecentFiles,
  onMenuOpenChange,
}: {
  menuInset: number;
  isDark: boolean;
  isGlass: boolean;
  disabled: boolean;
  accessibilityLabel: string;
  onPickSource: (source: AttachSourceId) => void;
  onRecentFiles?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const colors = THEME[isDark ? 'dark' : 'light'];
  const glassStyle = React.useMemo(
    () => (isGlass ? { backgroundColor: withAlpha(colors.foreground, isDark ? 0.13 : 0.08) } : undefined),
    [colors.foreground, isDark, isGlass],
  );
  const pick = (source: AttachSourceId) => () => deferAfterMenuDismiss(() => onPickSource(source));
  return (
    <AnchoredMenu
      side="top"
      cover
      outset={menuInset}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      onOpenChange={onMenuOpenChange}
      trigger={(open, expanded) => (
        <Button
          variant={isGlass ? 'ghost' : 'secondary'}
          size="icon-md"
          className={cn('rounded-full', isGlass && 'shadow-none')}
          style={glassStyle}
          hitSlop={CONTROL_HIT_SLOP}
          onPress={() => {
            haptics.tap();
            open();
          }}
          disabled={disabled}
          accessibilityLabel={accessibilityLabel}
          accessibilityState={{ expanded, disabled }}>
          <Icon as={PlusIcon} size={CONTROL_ICON_SIZE} />
        </Button>
      )}>
      <MenuRow icon={CameraIcon} label="Camera" onPress={pick('camera')} />
      <MenuRow icon={ImageIcon} label="Photos" onPress={pick('photos')} />
      <MenuRow icon={FileIcon} label="Files" onPress={pick('files')} />
      {onRecentFiles ? (
        <>
          <MenuSeparator />
          <MenuRow icon={StackIcon} label="Recent files" onPress={() => deferAfterMenuDismiss(onRecentFiles)} />
        </>
      ) : null}
    </AnchoredMenu>
  );
}
