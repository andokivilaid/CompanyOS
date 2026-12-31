import { describe, expect, test } from 'bun:test';
import { providerWeights } from './provider-weights';

describe('providerWeights', () => {
  test('every draft key is saved, and a blank or invalid entry is 0', () => {
    const { weights } = providerWeights({ platinum: '3', daytona: '', retired: 'abc' }, [
      'platinum',
      'daytona',
    ]);
    expect(weights).toEqual({ platinum: 3, daytona: 0, retired: 0 });
  });

  test('a draft key outside the allowed list is saved but takes no share', () => {
    expect(
      providerWeights({ retired: '98', platinum: '1', daytona: '1' }, ['platinum', 'daytona']),
    ).toEqual({
      weights: { retired: 98, platinum: 1, daytona: 1 },
      shares: [
        { provider: 'platinum', pct: 50 },
        { provider: 'daytona', pct: 50 },
      ],
    });
  });

  test('shares follow the allowed order and round on their own, so they need not add up to 100', () => {
    const { shares } = providerWeights({ a: '1', b: '1', c: '1' }, ['c', 'a', 'b']);
    expect(shares).toEqual([
      { provider: 'c', pct: 33 },
      { provider: 'a', pct: 33 },
      { provider: 'b', pct: 33 },
    ]);
    expect(providerWeights({ a: '1', b: '7' }, ['a', 'b']).shares.map((s) => s.pct)).toEqual([
      13, 88,
    ]);
  });

  test('a zero total, and an allowed provider the draft does not hold yet, draw 0', () => {
    expect(providerWeights({ a: '0', b: '' }, ['a', 'b']).shares.map((s) => s.pct)).toEqual([0, 0]);
    expect(providerWeights({}, ['a'])).toEqual({
      weights: {},
      shares: [{ provider: 'a', pct: 0 }],
    });
    expect(providerWeights({ a: '5' }, [])).toEqual({ weights: { a: 5 }, shares: [] });
  });
});
