import * as Haptics from 'expo-haptics';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { useSoundStore } from '@/stores/sound-store';

// Single source of truth for whether the device should buzz, read live from
// the persisted sound store (default ON, toggled in Settings → Sounds).
//
// We expose two things:
//   1. `haptics.{tap,medium,selection,success,warning}` — convenience wrappers
//      with intent-based names (used by chat, bottom bar, etc).
//   2. `installHapticsGate()` — called once at app boot from the root layout.
//      It monkey-patches the underlying `expo-haptics` module so that the
//      ~140 other call sites that import `* as Haptics` from `expo-haptics`
//      directly are also silenced when the user turns haptics off, without
//      having to migrate each one.
//
// Why a getter call per fire (instead of caching the flag): the user can
// toggle the setting at any time and we want the change to take effect
// instantly — and Zustand's `getState()` is a cheap synchronous read.

const isEnabled = (): boolean => {
  // Defensive try/catch in case this runs before the store is hydrated from
  // AsyncStorage. Default to true so first-launch haptics aren't suppressed.
  try {
    return useSoundStore.getState().preferences.hapticsEnabled !== false;
  } catch {
    return true;
  }
};

const androidHaptic = (
  effect: Haptics.AndroidHaptics | undefined,
  fallback: () => Promise<void>,
): void => {
  if (Platform.OS === 'android' && effect && typeof Haptics.performAndroidHapticsAsync === 'function') {
    Haptics.performAndroidHapticsAsync(effect).catch(() => {});
    return;
  }
  fallback().catch(() => {});
};

export const haptics = {
  tap: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Clock_Tick, () =>
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
    );
  },
  medium: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Context_Click, () =>
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
    );
  },
  selection: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Segment_Tick, () => Haptics.selectionAsync());
  },
  success: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Confirm, () =>
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
    );
  },
  warning: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Reject, () =>
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning),
    );
  },
  error: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Reject, () =>
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error),
    );
  },
  // A surface opening (the project drawer). iOS: a light impact, which UIKit
  // silences when System Haptics is off. Android: the view's haptic feedback,
  // which honors the system touch feedback setting (impactAsync's Vibrator
  // does not).
  open: () => {
    if (!isEnabled()) return;
    androidHaptic(Haptics.AndroidHaptics?.Context_Click, () =>
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
    );
  },
};

/**
 * `haptics.open()` each time `open` turns true; a render with an unchanged
 * `open` fires nothing. A caller mounts closed (a mount with `open` true fires).
 */
export function useOpenHaptic(open: boolean): void {
  useEffect(() => {
    if (open) haptics.open();
  }, [open]);
}

// ---------------------------------------------------------------------------
// Global gate — patches expo-haptics so direct callers respect the setting
// and Android callers get crisp View HapticFeedbackConstants instead of buzzy
// raw Vibrator calls.
//
// Every file in this app uses `import * as Haptics from 'expo-haptics'`, which
// resolves to a single module namespace object. Replacing the async functions
// on that object once at startup means every subsequent call from anywhere —
// chat, settings rows, drawers, tool views — reads the wrapped version and
// gets gated.
// ---------------------------------------------------------------------------

let installed = false;

export function installHapticsGate(): void {
  if (installed) return;
  installed = true;

  const originalImpact = Haptics.impactAsync;
  const originalSelection = Haptics.selectionAsync;
  const originalNotification = Haptics.notificationAsync;
  const originalPerformAndroid = Haptics.performAndroidHapticsAsync;

  // Cast to `any` so we can write back onto the imported namespace. Metro's
  // interop layer makes these properties writable; this is the same trick
  // libraries like `react-native-reanimated` use to install global handlers.
  const HapticsAny = Haptics as any;

  if (typeof originalPerformAndroid === 'function') {
    HapticsAny.performAndroidHapticsAsync = (type: Haptics.AndroidHaptics) => {
      if (!isEnabled()) return Promise.resolve();
      return originalPerformAndroid(type);
    };
  }

  HapticsAny.impactAsync = (style?: Haptics.ImpactFeedbackStyle) => {
    if (!isEnabled()) return Promise.resolve();
    if (Platform.OS === 'android' && typeof originalPerformAndroid === 'function') {
      const effect =
        style === Haptics.ImpactFeedbackStyle.Light || style === Haptics.ImpactFeedbackStyle.Soft
          ? Haptics.AndroidHaptics?.Clock_Tick
          : Haptics.AndroidHaptics?.Context_Click;
      if (effect) return originalPerformAndroid(effect);
    }
    return originalImpact(style);
  };

  HapticsAny.selectionAsync = () => {
    if (!isEnabled()) return Promise.resolve();
    if (
      Platform.OS === 'android' &&
      typeof originalPerformAndroid === 'function' &&
      Haptics.AndroidHaptics?.Segment_Tick
    ) {
      return originalPerformAndroid(Haptics.AndroidHaptics.Segment_Tick);
    }
    return originalSelection();
  };

  HapticsAny.notificationAsync = (type?: Haptics.NotificationFeedbackType) => {
    if (!isEnabled()) return Promise.resolve();
    if (Platform.OS === 'android' && typeof originalPerformAndroid === 'function') {
      const effect =
        type === Haptics.NotificationFeedbackType.Success
          ? Haptics.AndroidHaptics?.Confirm
          : Haptics.AndroidHaptics?.Reject;
      if (effect) return originalPerformAndroid(effect);
    }
    return originalNotification(type);
  };
}
