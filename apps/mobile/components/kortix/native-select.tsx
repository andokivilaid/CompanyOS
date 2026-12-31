/**
 * NativeSelect — a control that opens the platform's own dropdown to pick one
 * value (Jay, 2026-12-04: the Library's kind pill and its header ···).
 *
 * - iOS: a SwiftUI `Menu` through `@expo/ui` (Liquid Glass on iOS 26) around
 *   an inline `Picker`: the system checks the chosen row and VoiceOver reads
 *   it as selected. The trigger is SwiftUI too: `ios.label` draws a pill
 *   (glyph · title · chevron), `ios.icon` a 44pt header glyph, `ios.value` a
 *   settings row's trailing value, "Light ⌃⌄" (the chosen label in muted
 *   Roobert and `chevron.up.chevron.down`; the iOS Settings pattern,
 *   Jay, 2026-12-08). `SettingsSelectRow` in `settings-list` draws that row.
 *   `ios.field` draws a full-width form field.
 * - Android: the app's own `AnchoredMenu` over the React Native trigger the
 *   caller draws (`renderTrigger`), with the chosen row checked. Zero `@expo/ui`
 *   or Jetpack Compose is loaded on Android.
 *
 * `@expo/ui` is required, not imported, and only on iOS where the binary has
 * the `ExpoUI` native module, so Android, bun tests, and older iOS binaries
 * never load it. Without a dropdown, the trigger steps to the next value on
 * each press: still usable, never a dead control. `SettingsSelectRow` never
 * uses that fallback: it lists the choices as checked rows instead
 * (`NATIVE_SELECT_AVAILABLE`).
 */
import * as React from 'react';
import { Platform, View } from 'react-native';
import { useColorScheme } from 'nativewind';

import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';
import { useControlFill } from '@/components/kortix/surface-context';
import { circleSwatchPng } from '@/lib/ui/swatch-png';

/**
 * A menu swatch bitmap: the menu fits it to its icon slot, and the dot spans
 * 62% of it, the size of a `circle.fill` symbol.
 */
const MENU_SWATCH_PX = 66;
const MENU_SWATCH_FILL = 0.62;
const swatchUrl = (color: string) => circleSwatchPng(color, MENU_SWATCH_PX, MENU_SWATCH_FILL);

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type SwiftUIModifiers = typeof import('@expo/ui/swift-ui/modifiers');
type ThemeModule = typeof import('@/lib/utils/theme');
type LiquidGlassModule = typeof import('@/components/kortix/liquid-glass');
type AnchoredMenuModule = typeof import('@/components/kortix/anchored-menu');
type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

const native: {
  ios: {
    ui: SwiftUIModule;
    modifiers: SwiftUIModifiers;
    theme: ThemeModule;
    liquidGlass: LiquidGlassModule | null;
  } | null;
  android: AnchoredMenuModule | null;
} = (() => {
  const none = { ios: null, android: null };
  const os = Platform?.OS;
  if (os === 'android') {
    try {
      return {
        ios: null,
        android: require('@/components/kortix/anchored-menu') as AnchoredMenuModule,
      };
    } catch {
      return none;
    }
  }
  if (os !== 'ios') return none;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return none;
    let liquidGlass: LiquidGlassModule | null = null;
    try {
      liquidGlass = require('@/components/kortix/liquid-glass') as LiquidGlassModule;
    } catch {
      liquidGlass = null;
    }
    return {
      ios: {
        ui: require('@expo/ui/swift-ui') as SwiftUIModule,
        modifiers: require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers,
        // Hoisted out of render; lazy-loaded only on iOS with `ExpoUI` so
        // bun tests never pull expo-router via `lib/utils/theme`.
        theme: require('@/lib/utils/theme') as ThemeModule,
        liquidGlass,
      },
      android: null,
    };
  } catch {
    return none;
  }
})();

function useNoLiquidGlass(): boolean {
  return false;
}

/** True where `NativeSelect` opens a dropdown (iOS with `ExpoUI`, or Android), not the step-through fallback. */
export const NATIVE_SELECT_AVAILABLE = native.ios != null || native.android != null;
export const IOS_NATIVE_SELECT_AVAILABLE = native.ios != null;

/**
 * The trailing value's height on iOS: the 44pt HIG tap target. It is taller
 * than a row's text line, so `SettingsSelectRow` lets it overflow into the
 * row's vertical padding (`VALUE_TRIGGER_OVERFLOW`) instead of growing the row.
 */
export const VALUE_TRIGGER_HEIGHT = 44;

export interface NativeSelectOption<T extends string> {
  value: T;
  label: string;
  /** The row's glyph on iOS. */
  systemImage?: SFSymbol;
  /** Optional color dot swatch (`#rrggbb`) shown in the trigger and option menu. */
  tint?: string;
}

interface NativeSelectProps<T extends string> {
  value: T;
  options: readonly NativeSelectOption<T>[];
  onChange: (value: T) => void;
  accessibilityLabel: string;
  /** The Android (and fallback) trigger: a React Native control that calls `open` on press. */
  renderTrigger: (open: () => void) => React.ReactElement;
  /** The iOS trigger: a pill, header glyph, settings value, or full-width field. */
  ios:
    | { kind: 'label'; title: string; systemImage?: SFSymbol }
    | { kind: 'icon'; systemImage: SFSymbol }
    | { kind: 'value' }
    | { kind: 'field'; text: string };
}

export function NativeSelect<T extends string>(props: NativeSelectProps<T>) {
  if (native.ios) return <IosSelect {...props} />;
  if (native.android) return <AndroidSelect {...props} />;
  return <FallbackSelect {...props} />;
}

/** A SwiftUI-only select for callers that supply their own fallback. */
export function IosNativeSelect<T extends string>(props: Omit<NativeSelectProps<T>, 'renderTrigger'>) {
  return native.ios ? <IosSelect {...props} /> : null;
}

function IosSelect<T extends string>({ value, options, onChange, accessibilityLabel, ios }: Omit<NativeSelectProps<T>, 'renderTrigger'>) {
  const { colorScheme } = useColorScheme();
  const controlFill = useControlFill();
  const iosNative = native.ios!;
  const { Host, Menu, Picker, Label, Image, HStack, Spacer, Text } = iosNative.ui;
  const m = iosNative.modifiers;
  const { THEME, toHexColor } = iosNative.theme;
  const useGlass = iosNative.liquidGlass?.useLiquidGlassAvailable ?? useNoLiquidGlass;
  const glassy = useGlass();
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const theme = THEME[scheme];
  const ink = toHexColor(theme.foreground);
  const muted = toHexColor(theme.mutedForeground);
  const pillFill = toHexColor(theme.secondary);
  const chosenOption = options.find((option) => option.value === value);
  const chosen = chosenOption?.label ?? '';
  const chosenTint = chosenOption?.tint;

  const label =
    ios.kind === 'field' ? (
      <HStack
        spacing={8}
        modifiers={[
          m.padding({ horizontal: 16 }),
          m.frame({ maxWidth: Infinity, alignment: 'leading' }),
          m.frame({ height: VALUE_TRIGGER_HEIGHT }),
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(toHexColor(theme.foreground)),
        ]}>
        {chosenTint ? (
          <Image
            systemName="circle.fill"
            size={10}
            color={chosenTint}
            modifiers={[m.foregroundStyle(chosenTint)]}
          />
        ) : null}
        <Text modifiers={[m.font({ family: 'Roobert-Regular', size: 16 }), m.lineLimit(1)]}>{ios.text}</Text>
        <Spacer />
        <Image systemName="chevron.up.chevron.down" size={12} modifiers={[m.foregroundStyle(muted)]} />
      </HStack>
    ) : ios.kind === 'value' ? (
      <HStack
        spacing={6}
        modifiers={[
          m.frame({ height: VALUE_TRIGGER_HEIGHT }),
          // The whole value takes the tap, not only the glyphs.
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(muted),
          m.accessibilityLabel(`${accessibilityLabel}, ${chosen}`),
        ]}>
        {chosenTint ? (
          <Image
            systemName="circle.fill"
            size={10}
            color={chosenTint}
            modifiers={[m.foregroundStyle(chosenTint)]}
          />
        ) : null}
        <Text modifiers={[m.font({ family: 'Roobert-Regular', size: 16 }), m.lineLimit(1)]}>{chosen}</Text>
        <Image systemName="chevron.up.chevron.down" size={12} />
      </HStack>
    ) : ios.kind === 'icon' ? (
      <Image
        systemName={ios.systemImage}
        size={19}
        modifiers={[
          m.frame({ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }),
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(ink),
          m.accessibilityLabel(accessibilityLabel),
        ]}
      />
    ) : (
      <HStack
        spacing={6}
        modifiers={[
          m.padding({ horizontal: 16 }),
          m.frame({ height: VALUE_TRIGGER_HEIGHT }),
          ...(!glassy ? [m.background(pillFill, m.shapes.capsule())] : []),
          m.contentShape(m.shapes.capsule()),
          m.foregroundStyle(ink),
          m.accessibilityLabel(accessibilityLabel),
        ]}>
        {ios.systemImage ? <Image systemName={ios.systemImage} size={15} /> : null}
        <Text modifiers={[m.font({ family: 'Roobert-Medium', size: 15 }), m.lineLimit(1), m.fixedSize({ horizontal: true })]}>
          {ios.title}
        </Text>
        <Image systemName="chevron.down" size={11} />
      </HStack>
    );

  // Never use `m.buttonStyle('glass')` inside `<Host matchContents>`: SwiftUI's
  // glass button draws a ~17pt shadow that the Host clips into a square halo.
  // On iOS 26, wrap the plain menu label in UIKit `LiquidGlass` instead; off
  // glass, keep the same 44pt capsule filled with the `secondary` token.
  const menu = (
    <Menu
      label={label}
      modifiers={
        ios.kind === 'label'
          ? [m.buttonStyle('plain'), m.menuIndicator('hidden')]
          : ios.kind === 'icon'
            ? [m.buttonStyle('plain')]
            : ios.kind === 'value'
              ? // A choice list keeps its order when the menu opens upward (a row low on the page).
                [m.menuOrder('fixed')]
              : ios.kind === 'field'
                ? [
                    m.menuStyle('button'),
                    m.buttonStyle('plain'),
                    m.menuIndicator('hidden'),
                    m.menuOrder('fixed'),
                    m.accessibilityLabel(`${accessibilityLabel}, ${ios.text}`),
                  ]
                : undefined
      }>
      {/* An inline Picker: iOS draws the checkmark on the chosen row and
          VoiceOver reads it as selected. */}
      <Picker
        label={accessibilityLabel}
        selection={value}
        onSelectionChange={(next) => {
          if (typeof next === 'string') onChange(next as T);
        }}
        modifiers={[m.pickerStyle('inline'), m.labelsHidden()]}>
        {options.map((option) =>
          option.tint ? (
            <Label
              key={option.value}
              title={option.label}
              icon={
                // A SwiftUI menu draws every SF Symbol in one colour, so a
                // tinted dot is a bitmap that keeps its own colour.
                swatchUrl(option.tint) ? (
                  <Image uiImage={swatchUrl(option.tint)!} />
                ) : (
                  <Image
                    systemName={option.systemImage ?? 'circle.fill'}
                    color={option.tint}
                    modifiers={[m.foregroundStyle(option.tint)]}
                  />
                )
              }
              modifiers={[m.tag(option.value)]}
            />
          ) : (
            <Label
              key={option.value}
              title={option.label}
              systemImage={option.systemImage}
              modifiers={[m.tag(option.value)]}
            />
          )
        )}
      </Picker>
    </Menu>
  );

  if (ios.kind === 'field') {
    // Yoga owns the field dimensions, so the menu does not reflow the form
    // when a longer value is picked or while the native sheet presents.
    return (
      <View className={`overflow-hidden rounded-xl ${controlFill}`} style={{ height: VALUE_TRIGGER_HEIGHT }}>
        <Host style={{ flex: 1 }} colorScheme={scheme}>
          {menu}
        </Host>
      </View>
    );
  }
  if (ios.kind === 'icon') {
    return (
      <View style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }}>
        <Host style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }} colorScheme={scheme}>
          {menu}
        </Host>
      </View>
    );
  }
  if (ios.kind === 'label' && glassy && iosNative.liquidGlass) {
    const { LiquidGlass } = iosNative.liquidGlass;
    return (
      <LiquidGlass radius={VALUE_TRIGGER_HEIGHT / 2} style={{ height: VALUE_TRIGGER_HEIGHT }}>
        <Host matchContents colorScheme={scheme}>
          {menu}
        </Host>
      </LiquidGlass>
    );
  }
  return (
    <Host matchContents colorScheme={scheme}>
      {menu}
    </Host>
  );
}

function AndroidSelect<T extends string>({
  value,
  options,
  onChange,
  accessibilityLabel,
  renderTrigger,
  ios,
}: NativeSelectProps<T>) {
  const { AnchoredMenu, MenuRow } = native.android!;
  return (
    <AnchoredMenu
      align={ios.kind === 'value' || ios.kind === 'icon' ? 'end' : 'start'}
      accessibilityLabel={accessibilityLabel}
      disabled={options.length === 0}
      trigger={renderTrigger}>
      {options.map((option) => (
        <MenuRow
          key={option.value}
          radio
          checked={option.value === value}
          label={option.label}
          leading={
            option.tint ? (
              <View className="size-3 rounded-full border border-border" style={{ backgroundColor: option.tint }} />
            ) : undefined
          }
          onPress={() => {
            if (option.value !== value) onChange(option.value);
          }}
        />
      ))}
    </AnchoredMenu>
  );
}

/** No `ExpoUI` in this binary: each press steps to the next value. */
function FallbackSelect<T extends string>({ value, options, onChange, renderTrigger }: NativeSelectProps<T>) {
  const next = () => {
    if (options.length === 0) return;
    const index = options.findIndex((option) => option.value === value);
    onChange(options[(index + 1) % options.length].value);
  };
  return renderTrigger(next);
}
