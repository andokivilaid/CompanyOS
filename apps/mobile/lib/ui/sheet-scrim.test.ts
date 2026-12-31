import { describe, expect, test } from 'bun:test';

import { sheetScrimColor } from './sheet-scrim';

/** `hsl(H S% L%)` → its 0–255 lightness level. */
function lightnessLevel(hsl: string): number {
  const m = hsl.match(/^hsl\([\d.]+ [\d.]+% ([\d.]+)%\)$/);
  if (!m) throw new Error(`not a plain hsl: ${hsl}`);
  return (Number(m[1]) / 100) * 255;
}

/** One channel of `over` at `alpha` composited on `under`. */
const composite = (under: number, over: number, alpha: number) => under * (1 - alpha) + over * alpha;

// `DARK_BACKGROUND` / `DARK_POPOVER` (= global.css `--background`
// / `--popover` in `.dark:root`, pinned by lib/utils/theme.test.ts).
const DARK_BACKGROUND = 'hsl(0 0% 0%)';
const DARK_POPOVER = 'hsl(239.9 3.6% 11.4%)';

describe('sheetScrimColor', () => {
  test('light mode keeps gorhom’s black scrim', () => {
    expect(sheetScrimColor(false, DARK_BACKGROUND)).toBeUndefined();
  });

  test('dark mode fades toward the OLED black page background', () => {
    expect(sheetScrimColor(true, DARK_BACKGROUND)).toBe(DARK_BACKGROUND);
    expect(lightnessLevel(sheetScrimColor(true, DARK_BACKGROUND)!)).toBe(0);
  });

  test('OLED dark page under the 50% scrim stays at pure black (0)', () => {
    const page = lightnessLevel(DARK_BACKGROUND); // 0
    const scrim = lightnessLevel(sheetScrimColor(true, DARK_BACKGROUND)!);
    expect(Math.round(composite(page, scrim, 0.5))).toBe(0);
  });

  test('white content dims by half, and the elevated sheet stays clearly above the dimmed OLED page', () => {
    const scrim = lightnessLevel(sheetScrimColor(true, DARK_BACKGROUND)!);
    expect(Math.round(composite(255, scrim, 0.5))).toBe(128);
    expect(lightnessLevel(DARK_POPOVER)).toBeGreaterThan(lightnessLevel(DARK_BACKGROUND));
  });
});
