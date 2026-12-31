/**
 * NativeMenuButton — an icon button that opens the iOS system menu (a SwiftUI
 * `Menu` through `@expo/ui`; Liquid Glass on iOS 26), with submenus and
 * checkmarks (Jay, 2026-11-11: the Files page's View options on iOS).
 *
 * A tap opens the menu, as a native pull-down button does. Items are data:
 * an `action` row (title, optional `subtitle` line, SF Symbol, `checked` draws a checkmark, `destructive`),
 * a `submenu` of action rows, or a `section`: an inline group (SwiftUI
 * `Section`) the menu separates from its neighbours with a divider, so a red
 * Delete sits alone at the bottom. The button draws only the glyph in a 44pt box
 * (`HEADER_BUTTON_PT`): the glass around it comes from where it sits
 * (`PageHeader`'s right column is one glass capsule).
 *
 * `NATIVE_MENU_AVAILABLE` is false on Android and on a binary without the
 * `ExpoUI` native module (an OTA update can reach one): the caller keeps its
 * React Native control (Files: the View options sheet).
 */
import * as React from 'react';
import { Platform, View } from 'react-native';
import { useColorScheme } from 'nativewind';

import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type SwiftUIModifiers = typeof import('@expo/ui/swift-ui/modifiers');
type ThemeModule = typeof import('@/lib/utils/theme');
/** An SF Symbol name `@expo/ui` accepts. */
export type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

/** `@expo/ui` only where the binary has it: required, not imported, so Android and bun tests never load it. */
const swiftUI: { ui: SwiftUIModule; modifiers: SwiftUIModifiers; theme: ThemeModule } | null = (() => {
  if (Platform?.OS !== 'ios') return null;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return null;
    return {
      ui: require('@expo/ui/swift-ui') as SwiftUIModule,
      modifiers: require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers,
      // Lazy-loaded alongside ExpoUI so bun tests never pull expo-router via `lib/utils/theme`.
      theme: require('@/lib/utils/theme') as ThemeModule,
    };
  } catch {
    return null;
  }
})();

/** True where `NativeMenuButton` renders (iOS with `ExpoUI`). */
export const NATIVE_MENU_AVAILABLE = swiftUI != null;

export interface NativeMenuAction {
  type: 'action';
  title: string;
  /**
   * A second, smaller line under the title (a count, or why the row is
   * disabled). The Button holds a `Label` and a `Text` side by side, which
   * a menu draws as title and subtitle.
   */
  subtitle?: string;
  systemImage?: SFSymbol;
  /** Draws a checkmark in place of `systemImage` (the active choice), or a leading checkmark beside `systemImage` when `toggle` is true. */
  checked?: boolean;
  /** Renders a SwiftUI `Toggle` inside the menu so checked rows keep both their leading checkmark and their trailing `systemImage`. */
  toggle?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  /** The menu stays open after a tap: one choice of several (iOS 16.4+). */
  keepOpen?: boolean;
  onPress: () => void;
}

export interface NativeSubmenu {
  type: 'submenu';
  title: string;
  systemImage?: SFSymbol;
  disabled?: boolean;
  items: NativeMenuAction[];
}

/** An inline group: a divider (and optional section header) around its items, no submenu. */
export interface NativeMenuSection {
  type: 'section';
  title?: string;
  items: (NativeMenuAction | NativeSubmenu)[];
}

/** A standalone menu divider between adjacent items. */
export interface NativeMenuDivider {
  kind: 'divider';
}

export type NativeMenuItem = NativeMenuAction | NativeSubmenu | NativeMenuSection | NativeMenuDivider;

/** Minimum Apple HIG touch target dimension in pt. */
const MIN_HIT_TARGET_PT = 44;

export interface NativeMenuButtonProps {
  /** The glyph on the button. */
  systemImage: SFSymbol;
  accessibilityLabel: string;
  /** Flat items (may include `section` groups or `divider` markers). */
  items?: NativeMenuItem[];
  /** Grouped sections rendered as SwiftUI `Section`s with native dividers between them. */
  sections?: NativeMenuItem[][];
  /** SwiftUI `menuOrder` modifier (`'fixed'` keeps top-to-bottom order when opening upward). */
  menuOrder?: 'fixed' | 'priority';
  /** Visual diameter of the control in pt (default `HEADER_BUTTON_PT`). Hit target stays >= 44pt. */
  size?: number;
  /** SF Symbol glyph size in pt (default `19`). */
  iconSize?: number;
  /** Optional circular background hex (`#rrggbb` or `#rrggbbaa`) drawn behind the glyph. */
  circleFillHex?: string;
  disabled?: boolean;
}

export function NativeMenuButton({
  systemImage,
  accessibilityLabel,
  items,
  sections,
  menuOrder: menuOrderProp,
  size = HEADER_BUTTON_PT,
  iconSize = 19,
  circleFillHex,
  disabled: isDisabled = false,
}: NativeMenuButtonProps) {
  const { colorScheme } = useColorScheme();
  if (!swiftUI) return null;
  const { Host, Menu, Button, Toggle, Image, Section, Divider, Label, Text } = swiftUI.ui;
  const {
    frame,
    contentShape,
    shapes,
    disabled,
    accessibilityLabel: a11yLabel,
    buttonStyle,
    foregroundStyle,
    background,
    menuOrder,
    menuActionDismissBehavior,
    opacity,
  } = swiftUI.modifiers;
  const { THEME, toHexColor } = swiftUI.theme;
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const ink = toHexColor(THEME[scheme].foreground);
  const hitSize = Math.max(size, MIN_HIT_TARGET_PT);
  const hitOverflow = (hitSize - size) / 2;

  const action = (item: NativeMenuAction, key: string) => {
    const itemModifiers = [
      ...(item.disabled ? [disabled(true)] : []),
      ...(item.keepOpen && typeof menuActionDismissBehavior === 'function'
        ? [menuActionDismissBehavior('disabled')]
        : []),
    ];
    const modifiers = itemModifiers.length > 0 ? itemModifiers : undefined;
    if (item.toggle && Toggle) {
      return (
        <Toggle
          key={key}
          isOn={Boolean(item.checked)}
          label={item.title}
          systemImage={item.systemImage}
          onIsOnChange={() => item.onPress()}
          modifiers={modifiers}
        />
      );
    }
    const icon = item.checked ? 'checkmark' : item.systemImage;
    const role = item.destructive ? 'destructive' : 'default';
    if (!item.subtitle) {
      return <Button key={key} label={item.title} systemImage={icon} role={role} onPress={item.onPress} modifiers={modifiers} />;
    }
    // Apple's menu pattern, `Button { Label(title, systemImage:); Text(subtitle) }`:
    // the Label and the subtitle Text are siblings under the Button, and the
    // menu draws the Text as the row's subtitle.
    return (
      <Button key={key} role={role} onPress={item.onPress} modifiers={modifiers}>
        <Label title={item.title} systemImage={icon} />
        <Text>{item.subtitle}</Text>
      </Button>
    );
  };

  const entry = (item: NativeMenuAction | NativeSubmenu, key: string) =>
    item.type === 'submenu' ? (
      <Menu
        key={`m${key}`}
        label={item.title}
        systemImage={item.systemImage}
        modifiers={item.disabled ? [disabled(true)] : undefined}>
        {item.items.map((sub, j) => action(sub, `m${key}-${j}`))}
      </Menu>
    ) : (
      action(item, `a${key}`)
    );

  const renderItem = (item: NativeMenuItem, key: string): React.ReactNode => {
    if ('kind' in item) {
      return <Divider key={`d${key}`} />;
    }
    if (item.type === 'section') {
      return (
        <Section key={`s${key}`} title={item.title}>
          {item.items.map((child, j) => entry(child, `s${key}-${j}`))}
        </Section>
      );
    }
    return entry(item, key);
  };

  const menuModifiers = [
    buttonStyle('plain'),
    ...(menuOrderProp ? [menuOrder(menuOrderProp)] : []),
    ...(isDisabled ? [disabled(true)] : []),
  ];

  // Never use `buttonStyle('glass')` inside `<Host>`: SwiftUI clips glass
  // shadow into a square halo. A plain circular fill keeps native press dimming
  // and anchors the Liquid Glass pull-down menu cleanly.
  const labelModifiers = [
    foregroundStyle(ink),
    frame({ width: size, height: size }),
    ...(circleFillHex ? [background(circleFillHex, shapes.circle())] : []),
    ...(hitSize > size ? [frame({ width: hitSize, height: hitSize })] : []),
    // The whole >=44pt box takes the tap, not only the glyph.
    contentShape(shapes.rectangle()),
    ...(isDisabled ? [opacity(0.5)] : []),
    a11yLabel(accessibilityLabel),
  ];

  return (
    <View
      style={
        hitOverflow > 0
          ? { width: hitSize, height: hitSize, margin: -hitOverflow }
          : { width: hitSize, height: hitSize }
      }>
      {/* SwiftUI moves its content away from the keyboard: beside an open keyboard
          the glyph left its box and the menu opened from the wrong place. */}
      <Host style={{ width: hitSize, height: hitSize }} colorScheme={scheme} ignoreSafeArea="keyboard">
        <Menu
          modifiers={menuModifiers}
          label={<Image systemName={systemImage} size={iconSize} modifiers={labelModifiers} />}>
          {sections
            ? sections
                .filter((group) => group.length > 0)
                .map((group, i) => (
                  <Section key={`g${i}`}>{group.map((item, j) => renderItem(item, `g${i}-${j}`))}</Section>
                ))
            : (items ?? []).map((item, i) => renderItem(item, `${i}`))}
        </Menu>
      </Host>
    </View>
  );
}
