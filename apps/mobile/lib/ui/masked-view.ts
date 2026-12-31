/**
 * Safe runtime check and loader for `@react-native-masked-view/masked-view`
 * (`RNCMaskedView`) on iOS.
 *
 * In JS, `require('@react-native-masked-view/masked-view')` succeeds even when
 * the native view manager / Fabric component is absent from the running binary
 * (Expo Go or an older native runtime receiving an OTA update), which crashes
 * with an invariant violation on mount. Check both `UIManager` (legacy/interop)
 * and the Fabric component registry before loading.
 */
import type * as React from 'react';
import type { ViewStyle } from 'react-native';

import { hasNativeComponent } from '@/lib/ui/native-sheet';

export type MaskedViewComponent = React.ComponentType<{
  maskElement: React.ReactElement;
  pointerEvents?: 'none';
  style?: ViewStyle;
  children?: React.ReactNode;
}>;

interface UIManagerLike {
  hasViewManagerConfig?: (name: string) => boolean;
}

export function supportsMaskedView(
  os: string | undefined,
  scope: unknown = globalThis,
  uiManager?: UIManagerLike | null,
): boolean {
  if (os !== 'ios') return false;
  if (hasNativeComponent('RNCMaskedView', scope)) return true;
  try {
    return uiManager?.hasViewManagerConfig?.('RNCMaskedView') === true;
  } catch {
    return false;
  }
}

let cached: MaskedViewComponent | null | undefined;

export function loadMaskedView(): MaskedViewComponent | null {
  if (cached !== undefined) return cached;
  try {
    const RN = require('react-native') as {
      Platform?: { OS?: string };
      UIManager?: UIManagerLike;
    };
    if (!supportsMaskedView(RN.Platform?.OS, globalThis, RN.UIManager)) {
      cached = null;
      return null;
    }
    cached = (require('@react-native-masked-view/masked-view') as { default: unknown })
      .default as MaskedViewComponent;
  } catch {
    cached = null;
  }
  return cached;
}
