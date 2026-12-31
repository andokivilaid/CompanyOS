import { PreviewFitProvider } from '../viewer/preview-fit';
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { IntlTestProvider } from '../../test-utils/intl';
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { VIDEO_STALL_MS, VideoRenderer, requestVideoFullscreen } from './video-renderer';

// VideoRenderer calls `useTranslations('hardcodedUi')` unconditionally for
// its error copy (see show-tool.test.tsx for the same requirement), so it
// needs a IntlTestProvider ancestor even though this render never
// reaches the error branch.
function withIntl(node: ReactNode) {
  return (
    <IntlTestProvider locale="en" onError={() => {}}>
      {node}
    </IntlTestProvider>
  );
}

describe('VideoRenderer — inert outside a PreviewFitProvider (Global Constraint 2)', () => {
  // `usePreviewFit()`'s report only fires from the <video>'s
  // `loadedmetadata` handler. `renderToStaticMarkup` performs a single,
  // effect- and event-free render pass (no DOM exists in this test runner —
  // see test-setup.ts), so `loadedmetadata` never dispatches and the report
  // call itself cannot be exercised here. What IS verifiable statically:
  // wiring `usePreviewFit()` into the component must not change what gets
  // rendered, with or without a provider ancestor — the render-time half of
  // "inert outside a PreviewFitProvider".
  test('renders the video, byte-identically with or without a PreviewFitProvider ancestor', () => {
    const bare = renderToStaticMarkup(
      withIntl(<VideoRenderer url="https://example.com/clip.mp4" />),
    );
    const wrapped = renderToStaticMarkup(
      withIntl(
        <PreviewFitProvider onMeasure={() => {}}>
          <VideoRenderer url="https://example.com/clip.mp4" />
        </PreviewFitProvider>,
      ),
    );

    expect(bare).toContain('src="https://example.com/clip.mp4"');
    expect(wrapped).toBe(bare);
  });
});

describe('video fullscreen on browsers without the standard API', () => {
  test('does not throw when the element has no requestFullscreen method', async () => {
    await expect(requestVideoFullscreen({})).resolves.toBeUndefined();
  });

  test('requests fullscreen when supported', async () => {
    let calls = 0;
    await requestVideoFullscreen({
      requestFullscreen: async () => {
        calls++;
      },
    });
    expect(calls).toBe(1);
  });
});

describe('a request that hangs fires no media event (KRTX-6340)', () => {
  const win = new Window();
  const globals: Record<string, unknown> = { window: win, document: win.document, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let root: Root;
  let container: HTMLElement;

  async function open(networkState: number, onError?: () => void) {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    jest.useFakeTimers();
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root.render(withIntl(<VideoRenderer url="/clip.mp4" onError={onError} />)));
    const video = container.querySelector('video');
    if (video) Object.defineProperties(video, { networkState: { value: networkState }, NETWORK_IDLE: { value: 1 } });
    return video;
  }
  const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });

  afterEach(async () => {
    await act(async () => root.unmount());
    jest.useRealTimers();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  test('no data for the whole wait is a failure, reported once; arriving data starts the wait over', async () => {
    let failures = 0;
    const video = await open(2, () => { failures++; });
    await pass(VIDEO_STALL_MS - 1);
    const progress = document.createEvent('Event');
    progress.initEvent('progress');
    video?.dispatchEvent(progress);
    await pass(VIDEO_STALL_MS - 1);
    expect(failures).toBe(0);
    await pass(1);
    expect(failures).toBe(1);
  });

  test('without an owner for the failure, the player shows its own error in place of the spinner', async () => {
    await open(2);
    await pass(VIDEO_STALL_MS);
    expect(container.querySelector('video')).toBeNull();
    expect(container.textContent).toContain('Failed to load video');
  });

  test('a browser that waits for Play before it downloads gets the Play button, not an error', async () => {
    let failures = 0;
    await open(1, () => { failures++; });
    await pass(VIDEO_STALL_MS);
    expect(failures).toBe(0);
    expect(container.querySelector('video')).not.toBeNull();
  });
});
