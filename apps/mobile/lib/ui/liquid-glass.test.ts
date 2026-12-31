import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_GLASS_TINT_ALPHA,
  hasLiquidGlassRuntime,
  resolveGlassTint,
  supportsLiquidGlass,
  translucentGlassTint,
} from './liquid-glass';

describe('supportsLiquidGlass', () => {
  test('iOS 26 and later with the glass module draw glass', () => {
    expect(supportsLiquidGlass('ios', '26.0', true)).toBe(true);
    expect(supportsLiquidGlass('ios', '26.5.1', true)).toBe(true);
    expect(supportsLiquidGlass('ios', '27.0', true)).toBe(true);
  });

  test('iOS before 26 keeps the opaque surface', () => {
    expect(supportsLiquidGlass('ios', '18.6', true)).toBe(false);
    expect(supportsLiquidGlass('ios', '17.0', true)).toBe(false);
  });

  test('a binary without the glass module keeps the opaque surface', () => {
    expect(supportsLiquidGlass('ios', '26.0', false)).toBe(false);
  });

  test('Android never draws glass', () => {
    expect(supportsLiquidGlass('android', 36, true)).toBe(false);
  });

  test('an unreadable version keeps the opaque surface', () => {
    expect(supportsLiquidGlass('ios', '', true)).toBe(false);
  });
});

describe('hasLiquidGlassRuntime', () => {
  test('requires both isGlassEffectAPIAvailable and isLiquidGlassAvailable when exported', () => {
    expect(
      hasLiquidGlassRuntime({
        isGlassEffectAPIAvailable: () => true,
        isLiquidGlassAvailable: () => true,
      }),
    ).toBe(true);
    expect(
      hasLiquidGlassRuntime({
        isGlassEffectAPIAvailable: () => true,
        isLiquidGlassAvailable: () => false,
      }),
    ).toBe(false);
    expect(
      hasLiquidGlassRuntime({
        isGlassEffectAPIAvailable: () => false,
        isLiquidGlassAvailable: () => true,
      }),
    ).toBe(false);
  });

  test('allows binaries that export only isGlassEffectAPIAvailable', () => {
    expect(hasLiquidGlassRuntime({ isGlassEffectAPIAvailable: () => true })).toBe(true);
    expect(hasLiquidGlassRuntime({ isGlassEffectAPIAvailable: () => false })).toBe(false);
  });

  test('returns false for missing or throwing modules', () => {
    expect(hasLiquidGlassRuntime(null)).toBe(false);
    expect(hasLiquidGlassRuntime({})).toBe(false);
    expect(
      hasLiquidGlassRuntime({
        isGlassEffectAPIAvailable: () => {
          throw new Error('unavailable');
        },
      }),
    ).toBe(false);
  });
});

describe('translucentGlassTint', () => {
  test('applies translucent alpha to opaque THEME hsl tokens', () => {
    expect(translucentGlassTint('hsl(0 0% 12.2%)')).toBe(`hsla(0, 0%, 12.2%, ${DEFAULT_GLASS_TINT_ALPHA})`);
    expect(translucentGlassTint('hsl(0 0% 100%)')).toBe(`hsla(0, 0%, 100%, ${DEFAULT_GLASS_TINT_ALPHA})`);
  });

  test('clamps opaque hsla/rgba/hex colors and preserves softer alpha', () => {
    expect(translucentGlassTint('hsla(0, 0%, 12.2%, 1)')).toBe('hsla(0, 0%, 12.2%, 0.78)');
    expect(translucentGlassTint('hsla(0, 0%, 12.2%, 0.45)')).toBe('hsla(0, 0%, 12.2%, 0.45)');
    expect(translucentGlassTint('rgb(20, 20, 20)')).toBe('rgba(20, 20, 20, 0.78)');
    expect(translucentGlassTint('rgba(20, 20, 20, 0.95)')).toBe('rgba(20, 20, 20, 0.78)');
    expect(translucentGlassTint('rgba(20, 20, 20, 0.5)')).toBe('rgba(20, 20, 20, 0.5)');
    expect(translucentGlassTint('#1f1f1f')).toBe('#1f1f1fc7');
    expect(translucentGlassTint('#1f1f1fff')).toBe('#1f1f1fc7');
    expect(translucentGlassTint('#1f1f1f40')).toBe('#1f1f1f40');
    expect(translucentGlassTint('#fff')).toBe('#ffffffc7');
  });

  test('returns undefined for empty inputs', () => {
    expect(translucentGlassTint(undefined)).toBeUndefined();
    expect(translucentGlassTint('')).toBeUndefined();
  });
});

describe('resolveGlassTint', () => {
  test('converts opaque THEME hsl tokens to opaque hex without double-diluting alpha', () => {
    expect(resolveGlassTint('hsl(0 0% 12.2%)')).toBe('#1f1f1f');
    expect(resolveGlassTint('hsl(211.1 5.3% 12.2%)')).toBe('#1d1f21');
    expect(resolveGlassTint('hsl(210.1 67.9% 99.5%)')).toBe('#fdfeff');
    expect(resolveGlassTint('hsl(0, 0%, 100%)')).toBe('#ffffff');
  });

  test('passes hex and explicit alpha tints straight through unchanged', () => {
    expect(resolveGlassTint('#1d1f21')).toBe('#1d1f21');
    expect(resolveGlassTint('#fdfeff')).toBe('#fdfeff');
    expect(resolveGlassTint('#1f1f1f40')).toBe('#1f1f1f40');
    expect(resolveGlassTint('hsla(0, 0%, 12.2%, 0.45)')).toBe('hsla(0, 0%, 12.2%, 0.45)');
    expect(resolveGlassTint('rgba(20, 20, 20, 0.5)')).toBe('rgba(20, 20, 20, 0.5)');
  });

  test('returns undefined for empty inputs', () => {
    expect(resolveGlassTint(undefined)).toBeUndefined();
    expect(resolveGlassTint('')).toBeUndefined();
    expect(resolveGlassTint('   ')).toBeUndefined();
  });
});
