import { describe, expect, test } from 'bun:test';

import { resolveWorkspaceMemory } from './workspace-memory';

// The memory screen's decision in every flag state. `config_volume` serves the
// layer `company`; without it the layer does not exist (the API answers 404),
// and turning on `chat` does not bring it back.
describe('resolveWorkspaceMemory', () => {
  const cases = [
    { chat: false, config_volume: false, page: 'unavailable', search: false },
    { chat: true, config_volume: false, page: 'unavailable', search: true },
    { chat: false, config_volume: true, page: 'memory', search: true },
    { chat: true, config_volume: true, page: 'memory', search: true },
  ] as const;

  for (const c of cases) {
    test(`chat ${c.chat ? 'on' : 'off'}, config_volume ${c.config_volume ? 'on' : 'off'}`, () => {
      expect(resolveWorkspaceMemory({ chat: c.chat, config_volume: c.config_volume }, false)).toEqual({
        page: c.page,
        search: c.search,
        row: c.config_volume,
      });
    });
  }

  test('a loading project row opens nothing', () => {
    expect(resolveWorkspaceMemory({ chat: true, config_volume: true }, true)).toEqual({
      page: 'loading',
      search: false,
      row: false,
    });
  });
});
