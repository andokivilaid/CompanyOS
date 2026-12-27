/**
 * NativeDatePicker — the iOS system date and time picker (SwiftUI
 * `DatePicker` through `@expo/ui`, compact style): one row, the title on the
 * left, the date and time buttons on the right; a tap opens the system popover.
 *
 * `NATIVE_DATE_PICKER_AVAILABLE` is false on Android and on a binary without
 * the `ExpoUI` native module (an OTA update can reach one): the caller keeps
 * its preset buttons.
 */
import * as React from 'react';
import { Platform } from 'react-native';
import { useColorScheme } from 'nativewind';

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type DatePickerComponent = NonNullable<React.ComponentProps<SwiftUIModule['DatePicker']>['displayedComponents']>[number];

/** `@expo/ui` only where the binary has it: required, not imported, so Android and bun tests never load it. */
const swiftUI: SwiftUIModule | null = (() => {
  if (Platform?.OS !== 'ios') return null;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return null;
    return require('@expo/ui/swift-ui') as SwiftUIModule;
  } catch {
    return null;
  }
})();

/** True where `NativeDatePicker` renders (iOS with `ExpoUI`). */
export const NATIVE_DATE_PICKER_AVAILABLE = swiftUI != null;

export function NativeDatePicker({
  title,
  value,
  onChange,
  components,
  minimumDate,
}: {
  title: string;
  value: Date;
  onChange: (date: Date) => void;
  components: DatePickerComponent[];
  /** The earliest date the picker offers. */
  minimumDate?: Date;
}) {
  const { colorScheme } = useColorScheme();
  if (!swiftUI) return null;
  const { Host, DatePicker } = swiftUI;
  return (
    <Host matchContents={{ vertical: true }} style={{ width: '100%' }} colorScheme={colorScheme === 'dark' ? 'dark' : 'light'}>
      <DatePicker
        title={title}
        selection={value}
        range={minimumDate ? { start: minimumDate } : undefined}
        displayedComponents={components}
        onDateChange={onChange}
      />
    </Host>
  );
}
