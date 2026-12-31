import { describe, expect, test } from 'bun:test';

import { supportsMaskedView } from './masked-view';

describe('supportsMaskedView', () => {
  test('returns false on Android and web regardless of native registries', () => {
    const scope = { __nativeComponentRegistry__hasComponent: () => true };
    const uiManager = { hasViewManagerConfig: () => true };
    expect(supportsMaskedView('android', scope, uiManager)).toBe(false);
    expect(supportsMaskedView('web', scope, uiManager)).toBe(false);
  });

  test('returns false on iOS when RNCMaskedView is absent from both native registries', () => {
    expect(supportsMaskedView('ios', {}, {})).toBe(false);
    expect(
      supportsMaskedView(
        'ios',
        { __nativeComponentRegistry__hasComponent: () => false },
        { hasViewManagerConfig: () => false },
      ),
    ).toBe(false);
  });

  test('returns true on iOS when RNCMaskedView is registered in either UIManager or Fabric registry', () => {
    expect(
      supportsMaskedView(
        'ios',
        { __nativeComponentRegistry__hasComponent: (n: string) => n === 'RNCMaskedView' },
        {},
      ),
    ).toBe(true);
    expect(
      supportsMaskedView(
        'ios',
        {},
        { hasViewManagerConfig: (n: string) => n === 'RNCMaskedView' },
      ),
    ).toBe(true);
  });
});
