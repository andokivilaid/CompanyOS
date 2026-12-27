import { describe, expect, test } from 'bun:test';
import { featureShown } from '../feature-flags.ts';

describe('featureShown', () => {
  test('a flagged item shows only with its flag', () => {
    expect(featureShown('apps', new Set(['apps']))).toBe(true);
    expect(featureShown('apps', new Set())).toBe(false);
    expect(featureShown(undefined, null)).toBe(true);
  });

  test('`kortix goals` shows in a goal_mode box without the goals flag: a chat binds its own goal', () => {
    expect(featureShown('goals', new Set(['goal_mode']))).toBe(true);
    expect(featureShown('goals', new Set(['drives']))).toBe(false);
    expect(featureShown('goals', null)).toBe(false);
  });

  test('a kortix_v2_ux item shows with kortix_bot: an older or self-hosted API sends only kortix_bot', () => {
    expect(featureShown('kortix_v2_ux', new Set(['kortix_bot']))).toBe(true);
    expect(featureShown('kortix_v2_ux', new Set(['kortix_v2_ux']))).toBe(true);
    expect(featureShown('kortix_v2_ux', new Set(['goals']))).toBe(false);
  });
});
