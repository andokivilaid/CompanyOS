'use client';

import {
  applyInterfaceThemes,
  clearInterfaceThemes,
  isThemedPath,
  normalizeDarkTheme,
  normalizeLightTheme,
} from '@/lib/interface-themes';
import { applyReduceMotion } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { useUserPreferencesStore } from '@kortix/ui/internal/stores/user-preferences-store';
import { ThemeProvider as NextThemesProvider } from 'next-themes';
import { usePathname } from 'next/navigation';
import * as React from 'react';

/**
 * Mirrors the stored light and dark palettes onto `<html>` as
 * `data-light-theme` / `data-dark-theme` while a themed route (/new,
 * /workspaces/**, /settings) is showing, and clears them on every other page.
 * `INTERFACE_THEME_INIT_SCRIPT` covers the first paint of a page load; this
 * covers client-side navigation and a new pick. A layout effect, so the
 * change lands in the same frame as the route that caused it.
 */
function ThemeChoiceSync() {
  const light = useUserPreferencesStore((s) => normalizeLightTheme(s.preferences.lightTheme));
  const dark = useUserPreferencesStore((s) => normalizeDarkTheme(s.preferences.darkTheme));
  const themed = isThemedPath(usePathname());

  React.useLayoutEffect(() => {
    if (themed) applyInterfaceThemes(document.documentElement, { light, dark });
    else clearInterfaceThemes(document.documentElement);
  }, [themed, light, dark]);

  return null;
}

/**
 * Mirrors the "Reduce motion" switch (Settings ▸ Preferences) onto `<html>` as
 * `data-reduce-motion` while a workspace route (`isThemedPath`: /workspaces,
 * /projects, /new, /settings) is showing, and clears it everywhere else, so
 * marketing and auth pages keep their motion. `INTERFACE_THEME_INIT_SCRIPT`
 * sets it for the first paint; this follows navigation and a flip of the switch.
 *
 * It reads the store directly, not through a hook: during hydration a
 * persisted store's hook returns its default (`false`), and a layout effect
 * driven by that value would strip the pre-paint attribute for a frame.
 */
function ReduceMotionSync() {
  const themed = isThemedPath(usePathname());

  React.useLayoutEffect(() => {
    const apply = () =>
      applyReduceMotion(
        document.documentElement,
        themed && useUserPreferencesStore.getState().preferences.reduceMotion === true,
      );
    apply();
    return useUserPreferencesStore.subscribe(apply);
  }, [themed]);

  return null;
}

export function ThemeProvider({
  children,
  ...props
}: React.ComponentProps<typeof NextThemesProvider>) {
  return (
    <NextThemesProvider {...props}>
      <ThemeChoiceSync />
      <ReduceMotionSync />
      {children}
    </NextThemesProvider>
  );
}
