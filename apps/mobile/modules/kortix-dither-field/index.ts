/**
 * The sign-in dither field on Android, which ships without Skia (iOS draws
 * the same field with a shader, `components/animations/dither-band.tsx`).
 *
 * `null` on iOS, in Expo Go and on a binary built before this module.
 */
import type { ComponentType } from 'react';
import { Platform, type ColorValue, type ViewProps } from 'react-native';
import { requireNativeView, requireOptionalNativeModule } from 'expo';

export interface DitherFieldProps extends ViewProps {
  /** The dots' color, from `processColor`. */
  ink: ColorValue | number;
  /** Height of the full-width fade under the top edge, in dp. */
  band: number;
  /** One still frame, or a stop on the current one. */
  still: boolean;
}

export const NativeDitherField: ComponentType<DitherFieldProps> | null =
  Platform.OS === 'android' && requireOptionalNativeModule('KortixDitherField')
    ? requireNativeView<DitherFieldProps>('KortixDitherField')
    : null;
