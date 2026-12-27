import { expect, test } from 'bun:test';

import { turbopackDevSettings } from './turbopack-dev';

// Exact: `turbopackPluginRuntimeStrategy: 'workerThreads'` swaps CSS and icon workers on Next 16.5.3 (random 500s).
const LAZY = { turbopackLazyDynamicImportsSSR: true } as const;

test('next dev compiles server-side import() targets on first use, unless KORTIX_TURBOPACK_LAZY=off', () => {
  expect(turbopackDevSettings(true, undefined)).toEqual(LAZY);
  expect(turbopackDevSettings(true, '')).toEqual(LAZY);
  expect(turbopackDevSettings(true, 'off')).toEqual({});
});

test('next build gets none of the dev settings', () => {
  expect(turbopackDevSettings(false, undefined)).toEqual({});
  expect(turbopackDevSettings(false, 'on')).toEqual({});
});
