/**
 * sheet-scrim — the colour of the overlay behind every bottom sheet
 * (`SheetBackdrop`, `components/kortix/sheet.tsx`).
 *
 * Light mode keeps gorhom's black scrim. Dark mode fades toward the OLED page
 * background (`--background`, `hsl(0 0% 0%)`, `#000000`) so the canvas stays
 * true OLED black (pixels off, no near-black red cast), bright content dims by
 * half (`white → rgb 128` at 50%), and the elevated sheet surface (`--popover`,
 * `hsl(239.9 3.6% 11.4%)` ≈ `#1c1c1e`) lifts crisply above the dimmed page.
 * The scrim's opacity is unchanged, so every call site's lighter overlay keeps
 * its strength.
 *
 * Pure data: unit-tested under `bun test`. The caller passes the page
 * background (`THEME.dark.background`, pinned to `global.css` by
 * `lib/utils/theme.test.ts`): importing `THEME` here would load react-native.
 */

/** The backdrop colour, or undefined for gorhom's own black. */
export function sheetScrimColor(isDark: boolean, darkPageBackground: string): string | undefined {
  return isDark ? darkPageBackground : undefined;
}
