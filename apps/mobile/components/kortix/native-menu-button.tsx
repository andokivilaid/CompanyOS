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
/** An SF Symbol name `@expo/ui` accepts. */
export type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

/** `@expo/ui` only where the binary has it: required, not imported, so Android and bun tests never load it. */
const swiftUI: { ui: SwiftUIModule; modifiers: SwiftUIModifiers } | null = (() => {
  if (Platform?.OS !== 'ios') return null;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return null;
    return {
      ui: require('@expo/ui/swift-ui') as SwiftUIModule,
      modifiers: require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers,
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
  /** Draws a checkmark in place of `systemImage` (the active choice). */
  checked?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  onPress: () => void;
}

export interface NativeSubmenu {
  type: 'submenu';
  title: string;
  systemImage?: SFSymbol;
  disabled?: boolean;
  items: NativeMenuAction[];
}

/** An inline group: a divider above and below it, no submenu. */
export interface NativeMenuSection {
  type: 'section';
  items: (NativeMenuAction | NativeSubmenu)[];
}

export type NativeMenuItem = NativeMenuAction | NativeSubmenu | NativeMenuSection;

export function NativeMenuButton({
  systemImage,
  accessibilityLabel,
  items,
}: {
  /** The glyph on the button. */
  systemImage: SFSymbol;
  accessibilityLabel: string;
  items: NativeMenuItem[];
}) {
  const { colorScheme } = useColorScheme();
  if (!swiftUI) return null;
  const { Host, Menu, Button, Image, Section, Label, Text } = swiftUI.ui;
  const { frame, contentShape, shapes, disabled, accessibilityLabel: a11yLabel, foregroundStyle } = swiftUI.modifiers;
  const ink = colorScheme === 'dark' ? 'white' : 'black';

  const action = (item: NativeMenuAction, key: string) => {
    const icon = item.checked ? 'checkmark' : item.systemImage;
    const role = item.destructive ? 'destructive' : 'default';
    const modifiers = item.disabled ? [disabled(true)] : undefined;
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

  return (
    <View style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }}>
      <Host style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }} colorScheme={colorScheme === 'dark' ? 'dark' : 'light'}>
        <Menu
          label={
            <Image
              systemName={systemImage}
              size={19}
              modifiers={[
                frame({ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }),
                // The whole 44pt box takes the tap, not only the glyph.
                contentShape(shapes.rectangle()),
                foregroundStyle(ink),
                a11yLabel(accessibilityLabel),
              ]}
            />
          }>
          {items.map((item, i) =>
            item.type === 'section' ? (
              <Section key={`s${i}`}>{item.items.map((child, j) => entry(child, `s${i}-${j}`))}</Section>
            ) : (
              entry(item, `${i}`)
            )
          )}
        </Menu>
      </Host>
    </View>
  );
}
