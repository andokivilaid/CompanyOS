import { describe, expect, test } from 'bun:test';
import { FeatureFlagOperatorOnlyError, writeProjectFeatureFlag } from './write';

describe('writeProjectFeatureFlag and operator-only flags', () => {
  test('refuses an operator-only flag unless the caller checked for an operator', async () => {
    await expect(writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'managed_pi', true)).rejects.toBeInstanceOf(FeatureFlagOperatorOnlyError);
    await expect(writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'path_access', true)).rejects.toBeInstanceOf(FeatureFlagOperatorOnlyError);
    await expect(writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'channels', true)).rejects.toBeInstanceOf(FeatureFlagOperatorOnlyError);
  });

  test('the legacy channels: a caller that is no operator may turn it off or reset it', async () => {
    for (const enabled of [false, null]) {
      const write = writeProjectFeatureFlag('00000000-0000-0000-0000-000000000000', 'channels', enabled).catch((err: unknown) => err);
      expect(await write).not.toBeInstanceOf(FeatureFlagOperatorOnlyError);
    }
  });
});
