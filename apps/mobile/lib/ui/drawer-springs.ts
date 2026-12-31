/**
 * drawer-springs — the project drawer's open and close motion (`ProjectScreen`
 * passes it to `react-native-drawer-layout` through
 * `patches/react-native-drawer-layout+4.2.10.patch`: `openSpringConfig`,
 * `closeSpringConfig`).
 *
 * The library has one spring (stiffness 1000, damping 500, mass 3): 4.6×
 * overdamped, it covers 90% of the width only after ~1.1s — a crawl.
 *
 * On iOS, BOTH taps and swipe releases run on snappy critically-damped
 * UIKit-equivalent springs (`overshootClamping: true` for zero bounce,
 * matching Claude iOS):
 * - Open:  stiffness 420, damping 41, mass 1 (~190ms to 90%, ~260ms visual settle)
 * - Close: stiffness 480, damping 44, mass 1 (~178ms to 90%, ~220ms visual settle)
 * Swipe releases pass the finger's velocity into the same spring so momentum
 * carries cleanly without ever being overwritten by a timed curve.
 *
 * On Android, taps run snappy Material timing (250ms open / 200ms close) and
 * swipe releases keep the critically-damped spring with finger velocity.
 *
 * Pure data: the progress helpers are the unit-tested proof.
 */

export type CubicBezier = readonly [number, number, number, number];

/** Ionic's iOS sheet curve (Vaul's drawer easing). */
export const IOS_SHEET_EASING: CubicBezier = [0.32, 0.72, 0, 1];
/** ease-out-quad: the gentlest ease-out — a fast start, the travel spread out. */
export const EASE_OUT_QUAD: CubicBezier = [0.25, 0.46, 0.45, 0.94];
/** Material 3 standard easing (`MOTION.easing.default`). */
export const MATERIAL_STANDARD_EASING: CubicBezier = [0.2, 0, 0, 1];

export interface DrawerSpring {
  stiffness: number;
  damping: number;
  mass: number;
}

export interface DrawerTiming {
  duration: number;
  easing: CubicBezier;
}

/**
 * Spring physics for the drawer, plus an optional timed curve for taps.
 * iOS omits `timing` so taps and swipe releases share one spring; Android
 * supplies `timing` for taps and uses the spring on swipe releases.
 */
export interface DrawerMotion extends DrawerSpring {
  timing?: DrawerTiming;
}

function isAndroidRuntime(): boolean {
  try {
    // Loaded lazily so pure unit tests (Bun) can import this module without
    // mocking `react-native`. Metro resolves `require('react-native')` on device.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

export const IOS_DRAWER_OPEN: DrawerMotion = {
  stiffness: 420,
  damping: 41,
  mass: 1,
};

export const IOS_DRAWER_CLOSE: DrawerMotion = {
  stiffness: 480,
  damping: 44,
  mass: 1,
};

export const ANDROID_DRAWER_OPEN: DrawerMotion & { timing: DrawerTiming } = {
  stiffness: 420,
  damping: 41,
  mass: 1,
  timing: { duration: 250, easing: MATERIAL_STANDARD_EASING },
};

export const ANDROID_DRAWER_CLOSE: DrawerMotion & { timing: DrawerTiming } = {
  stiffness: 480,
  damping: 44,
  mass: 1,
  timing: { duration: 200, easing: EASE_OUT_QUAD },
};

const IS_ANDROID = isAndroidRuntime();

export const DRAWER_OPEN: DrawerMotion = IS_ANDROID ? ANDROID_DRAWER_OPEN : IOS_DRAWER_OPEN;
export const DRAWER_CLOSE: DrawerMotion = IS_ANDROID ? ANDROID_DRAWER_CLOSE : IOS_DRAWER_CLOSE;

/** A cubic-bezier easing's output at time fraction `x` (Newton's method on x(t)). */
export function cubicBezierProgress([x1, y1, x2, y2]: CubicBezier, x: number): number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  let t = x;
  for (let i = 0; i < 20; i++) {
    const err = ((ax * t + bx) * t + cx) * t - x;
    if (Math.abs(err) < 1e-7) break;
    const slope = (3 * ax * t + 2 * bx) * t + cx;
    t = Math.min(1, Math.max(0, t - err / (slope || 1e-6)));
  }
  return ((ay * t + by) * t + cy) * t;
}

/** When a timed curve reaches 80%, 90% and 99% (ms), and how far it gets in the first 16ms frame. */
export function timingProgressTimes(
  timing: DrawerTiming,
): { p80: number; p90: number; p99: number; firstFrame: number } {
  let p80 = NaN;
  let p90 = NaN;
  let p99 = NaN;
  for (let ms = 0; ms <= timing.duration; ms += 0.5) {
    const y = cubicBezierProgress(timing.easing, ms / timing.duration);
    if (Number.isNaN(p80) && y >= 0.8) p80 = ms;
    if (Number.isNaN(p90) && y >= 0.9) p90 = ms;
    if (Number.isNaN(p99) && y >= 0.99) p99 = ms;
  }
  return { p80, p90, p99, firstFrame: cubicBezierProgress(timing.easing, 16 / timing.duration) };
}

/**
 * A spring from rest over a unit travel: when it reaches 90% and 99% (ms), and
 * how far past the target it swings. Integrated at 0.1ms.
 */
export function springProgressTimes(spring: DrawerSpring): { p90: number; p99: number; overshoot: number } {
  const dt = 0.0001;
  let x = 0;
  let v = 0;
  let p90 = NaN;
  let p99 = NaN;
  let peak = 0;
  for (let step = 1; step <= 50_000; step++) {
    const a = (-spring.stiffness * (x - 1) - spring.damping * v) / spring.mass;
    v += a * dt;
    x += v * dt;
    peak = Math.max(peak, x);
    const ms = step * dt * 1000;
    if (Number.isNaN(p90) && x >= 0.9) p90 = ms;
    if (Number.isNaN(p99) && x >= 0.99) {
      p99 = ms;
      break;
    }
  }
  return { p90, p99, overshoot: Math.max(0, peak - 1) };
}
