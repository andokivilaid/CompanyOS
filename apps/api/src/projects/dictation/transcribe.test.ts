import { describe, expect, test } from 'bun:test';
import { dictationPriceUsd } from '../../billing/services/tiers';

describe('dictationPriceUsd', () => {
  test('charges 1 credit ($0.01) per minute, per second', () => {
    expect(dictationPriceUsd(60)).toBe(0.01);
    expect(dictationPriceUsd(30)).toBe(0.005);
    expect(dictationPriceUsd(1)).toBeCloseTo(0.01 / 60, 10);
    expect(dictationPriceUsd(600)).toBe(0.1);
  });

  test('charges nothing for no audio or a nonsense duration', () => {
    expect(dictationPriceUsd(0)).toBe(0);
    expect(dictationPriceUsd(-5)).toBe(0);
    expect(dictationPriceUsd(Number.NaN)).toBe(0);
  });
});
