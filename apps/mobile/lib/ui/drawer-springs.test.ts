import { describe, expect, test } from 'bun:test';

import {
  ANDROID_DRAWER_CLOSE,
  ANDROID_DRAWER_OPEN,
  DRAWER_CLOSE,
  DRAWER_OPEN,
  EASE_OUT_QUAD,
  IOS_DRAWER_CLOSE,
  IOS_DRAWER_OPEN,
  IOS_SHEET_EASING,
  MATERIAL_STANDARD_EASING,
  cubicBezierProgress,
  springProgressTimes,
  timingProgressTimes,
  type DrawerSpring,
} from './drawer-springs';

/** The library's own spring, the one every open used before (Jay, 2026-09-27). */
const LIBRARY_SPRING: DrawerSpring = { stiffness: 1000, damping: 500, mass: 3 };

describe('cubicBezierProgress', () => {
  test('ends at 0 and 1, and the iOS sheet curve is past halfway at 16% of the time', () => {
    expect(cubicBezierProgress(IOS_SHEET_EASING, 0)).toBeCloseTo(0, 5);
    expect(cubicBezierProgress(IOS_SHEET_EASING, 1)).toBeCloseTo(1, 5);
    expect(cubicBezierProgress(IOS_SHEET_EASING, 0.162)).toBeGreaterThan(0.5);
  });
});

describe('drawer motion', () => {
  test('the library spring crawls: 90% of the travel takes over a second', () => {
    expect(springProgressTimes(LIBRARY_SPRING).p90).toBeGreaterThan(1000);
  });

  test('iOS uses snappy critically damped springs for both taps and swipe releases (no timing override)', () => {
    expect(DRAWER_OPEN).toEqual(IOS_DRAWER_OPEN);
    expect(DRAWER_CLOSE).toEqual(IOS_DRAWER_CLOSE);
    expect(IOS_DRAWER_OPEN.timing).toBeUndefined();
    expect(IOS_DRAWER_CLOSE.timing).toBeUndefined();

    const open = springProgressTimes(IOS_DRAWER_OPEN);
    expect(open.p90).toBeGreaterThan(170);
    expect(open.p90).toBeLessThan(210);
    expect(open.p99).toBeLessThan(340);
    expect(open.overshoot).toBeLessThan(0.001);

    const close = springProgressTimes(IOS_DRAWER_CLOSE);
    expect(close.p90).toBeLessThan(open.p90);
    expect(close.p90).toBeGreaterThan(160);
    expect(close.p99).toBeLessThan(315);
    expect(close.overshoot).toBeLessThan(0.001);
  });

  test('Android keeps snappy Material timing for taps (250ms open / 200ms close)', () => {
    expect(ANDROID_DRAWER_OPEN.timing).toEqual({ duration: 250, easing: MATERIAL_STANDARD_EASING });
    expect(ANDROID_DRAWER_CLOSE.timing).toEqual({ duration: 200, easing: EASE_OUT_QUAD });

    const open = timingProgressTimes(ANDROID_DRAWER_OPEN.timing);
    const close = timingProgressTimes(ANDROID_DRAWER_CLOSE.timing);
    expect(open.p90).toBeLessThan(150);
    expect(close.p99).toBeLessThan(200);
    expect(ANDROID_DRAWER_CLOSE.timing.duration).toBeLessThan(ANDROID_DRAWER_OPEN.timing.duration);
  });

  test('every drawer spring is critically damped with zero overshoot', () => {
    for (const motion of [IOS_DRAWER_OPEN, IOS_DRAWER_CLOSE, ANDROID_DRAWER_OPEN, ANDROID_DRAWER_CLOSE]) {
      const { stiffness, damping, mass } = motion;
      expect(damping).toBeCloseTo(2 * Math.sqrt(stiffness * mass), 0);
      expect(springProgressTimes(motion).overshoot).toBeLessThan(0.001);
    }
  });
});
