import { expect, test } from 'bun:test';
import { shouldIgnoreSentryBrowserNoise } from '../browser-error-noise';

// KRTX-6183: an injected script replaces `document.createEvent` and calls the
// native method without its `document`.
const message = 'Illegal invocation';
const tracker = { filename: 'app:///lftracker_v1_synthetic.js', function: 'yt' };
const wrapper = { filename: 'app:///dist/inject_content.js', function: 'document.createEvent' };
const bundle = { filename: 'app:///_next/static/immutable/chunks/synthetic.js', function: 'r' };

function event(value = message, frames = [tracker, tracker, wrapper]) {
  return { exception: { values: [{ type: 'TypeError', value, stacktrace: { frames } }] } };
}

test('filters the unbound native call thrown by the injected createEvent wrapper', () => {
  expect(shouldIgnoreSentryBrowserNoise(event())).toBe(true);
});

test('preserves our frames, other throw sites, other messages and no stack', () => {
  const ours = [
    bundle,
    { filename: 'apps/web/src/app/page.tsx', function: 'render' },
    { filename: 'packages/ui/src/session/index.ts', function: 'render' },
  ];
  for (const frame of ours) {
    expect(shouldIgnoreSentryBrowserNoise(event(message, [frame, wrapper]))).toBe(false);
  }
  expect(shouldIgnoreSentryBrowserNoise(event(message, [wrapper, tracker]))).toBe(false);
  expect(shouldIgnoreSentryBrowserNoise(event(message, [{ ...wrapper, filename: 'app:///dist/other.js' }]))).toBe(false);
  expect(shouldIgnoreSentryBrowserNoise(event("Cannot read properties of undefined (reading 'x')"))).toBe(false);
  expect(shouldIgnoreSentryBrowserNoise(event(message, []))).toBe(false);
});
