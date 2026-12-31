import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import * as ReactNative from 'react-native';
import * as NativeWind from 'nativewind';
import { log } from '@/lib/logger';
import type { AccentTintId } from '@/lib/ui/accent-tint';
import {
  DEFAULT_THEME_PREFERENCE,
  parseThemePreference,
  type ThemePreference,
} from './theme-preference';

const THEME_PREFERENCE_KEY = '@theme_preference';
const ACCENT_TINT_KEY = '@accent_tint';
const DEFAULT_ACCENT_TINT: AccentTintId = 'default';
const VALID_ACCENT_TINTS = new Set<string>([
  'default',
  'blue',
  'cyan',
  'green',
  'yellow',
  'orange',
  'pink',
  'purple',
]);

function parseStoredTint(saved: string | null | undefined): AccentTintId {
  return saved && VALID_ACCENT_TINTS.has(saved) ? (saved as AccentTintId) : DEFAULT_ACCENT_TINT;
}

export type { AccentTintId, ThemePreference };
export type ResolvedTheme = 'light' | 'dark';

interface ThemeState {
  /** User's preference: light, dark, or system */
  preference: ThemePreference;
  /** The actual resolved theme based on preference and system setting */
  resolvedTheme: ResolvedTheme;
  /** User's selected accent tint */
  tint: AccentTintId;
  /** Whether theme and accent tint have been loaded from storage */
  isLoaded: boolean;
  /** Initialize theme and accent tint in parallel from AsyncStorage */
  initialize: () => Promise<void>;
  /** Set theme preference and persist */
  setPreference: (preference: ThemePreference) => Promise<void>;
  /** Set accent tint and persist */
  setTint: (tint: AccentTintId) => Promise<void>;
  /** Toggle between light and dark (ignores system) */
  toggle: () => Promise<void>;
}

function getSystemTheme(): ResolvedTheme {
  return ReactNative.Appearance?.getColorScheme?.() === 'dark' ? 'dark' : 'light';
}

function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === 'system') {
    return getSystemTheme();
  }
  return preference;
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  preference: DEFAULT_THEME_PREFERENCE,
  resolvedTheme: resolveTheme(DEFAULT_THEME_PREFERENCE),
  tint: DEFAULT_ACCENT_TINT,
  isLoaded: false,

  initialize: async () => {
    try {
      let savedPreference: string | null = null;
      let savedTint: string | null = null;
      if (typeof AsyncStorage.multiGet === 'function') {
        const entries = await AsyncStorage.multiGet([THEME_PREFERENCE_KEY, ACCENT_TINT_KEY]);
        for (const [key, value] of entries) {
          if (key === THEME_PREFERENCE_KEY) savedPreference = value;
          else if (key === ACCENT_TINT_KEY) savedTint = value;
        }
      } else {
        [savedPreference, savedTint] = await Promise.all([
          AsyncStorage.getItem(THEME_PREFERENCE_KEY),
          AsyncStorage.getItem(ACCENT_TINT_KEY),
        ]);
      }
      log.log('🌓 Theme store: Loading preference from storage:', { savedPreference, savedTint });

      const preference = parseThemePreference(savedPreference);
      const tint = parseStoredTint(savedTint);
      // Apply to NativeWind BEFORE reading `Appearance.getColorScheme()` so a
      // `'system'` preference clears any prior `Appearance.setColorScheme`
      // override and resolves the true OS color scheme.
      NativeWind.colorScheme?.set?.(preference);
      const resolvedTheme = resolveTheme(preference);

      log.log('🌓 Theme store: Initialized with:', { preference, resolvedTheme, tint });

      set({ preference, resolvedTheme, tint, isLoaded: true });
    } catch (error) {
      log.error('🌓 Theme store: Failed to load preference:', error);
      NativeWind.colorScheme?.set?.(DEFAULT_THEME_PREFERENCE);
      set({
        preference: DEFAULT_THEME_PREFERENCE,
        resolvedTheme: resolveTheme(DEFAULT_THEME_PREFERENCE),
        tint: DEFAULT_ACCENT_TINT,
        isLoaded: true,
      });
    }
  },

  setPreference: async (preference: ThemePreference) => {
    // Apply to NativeWind BEFORE reading `Appearance.getColorScheme()` so
    // switching from `'light'`/`'dark'` back to `'system'` clears the override
    // first and never resolves a stale color scheme.
    NativeWind.colorScheme?.set?.(preference);
    const resolvedTheme = resolveTheme(preference);

    log.log('🌓 Theme store: Setting preference:', { preference, resolvedTheme });

    set({ preference, resolvedTheme });

    try {
      await AsyncStorage.setItem(THEME_PREFERENCE_KEY, preference);
      log.log('🌓 Theme store: Preference saved to storage');
    } catch (error) {
      log.error('🌓 Theme store: Failed to save preference:', error);
    }
  },

  setTint: async (tint: AccentTintId) => {
    const next = parseStoredTint(tint);
    log.log('🎨 Theme store: Setting accent tint:', next);

    set({ tint: next });

    try {
      await AsyncStorage.setItem(ACCENT_TINT_KEY, next);
      log.log('🎨 Theme store: Accent tint saved to storage');
    } catch (error) {
      log.error('🎨 Theme store: Failed to save accent tint:', error);
    }
  },

  toggle: async () => {
    const { resolvedTheme } = get();
    const newPreference: ThemePreference = resolvedTheme === 'dark' ? 'light' : 'dark';
    await get().setPreference(newPreference);
  },
}));

// Listen to system theme changes
ReactNative.Appearance?.addChangeListener?.(({ colorScheme }) => {
  const state = useThemeStore.getState();
  if (state.preference === 'system') {
    const resolvedTheme = colorScheme === 'dark' ? 'dark' : 'light';
    log.log('🌓 Theme store: System theme changed to:', resolvedTheme);
    useThemeStore.setState({ resolvedTheme });
  }
});

