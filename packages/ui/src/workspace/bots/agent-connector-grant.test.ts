import { expect, test } from 'bun:test';

import { holdsConnector } from './agent-connector-grant';

test('an Agent holds the built-in connectors and what its grant names', () => {
  for (const grant of [undefined, 'none', []] as const) {
    expect(holdsConnector(grant as never, 'kortix')).toBe(true);
    expect(holdsConnector(grant as never, 'gmail')).toBe(false);
  }
  expect(holdsConnector('all', 'gmail')).toBe(true);
  expect(holdsConnector(['gmail'], 'gmail')).toBe(true);
  expect(holdsConnector(['gmail'], 'slack')).toBe(false);
});
