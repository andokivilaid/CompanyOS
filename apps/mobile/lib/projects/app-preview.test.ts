import { describe, expect, test } from 'bun:test';

import {
  PREVIEW_CONTENT_JS,
  PREVIEW_INJECTED_JS,
  PREVIEW_VIEWPORT_WIDTH,
  allowPreviewNavigation,
  appPreviewState,
  createPreviewSlots,
  isBlankSnapshot,
  rawCapturePixels,
} from './app-preview';

const running = {
  viewer_can_access: true,
  active_deployment_id: 'dep-1',
  desired_state: 'running' as const,
  hosting_type: 'sandbox' as const,
  capabilities: ['preview' as const],
  url: 'https://example.invalid',
  external_url: null,
};

describe('appPreviewState', () => {
  test('a running App that can be previewed loads live', () => {
    expect(appPreviewState(running)).toBe('live');
  });

  test('viewer_can_access false is denied before every other check', () => {
    expect(appPreviewState({ ...running, viewer_can_access: false })).toBe('denied');
    expect(
      appPreviewState({ ...running, viewer_can_access: false, active_deployment_id: null }),
    ).toBe('denied');
  });

  test('viewer_can_access undefined is unknown, not denied', () => {
    expect(appPreviewState({ ...running, viewer_can_access: undefined })).toBe('live');
  });

  test('not deployed and suspended show their status, no preview', () => {
    expect(appPreviewState({ ...running, active_deployment_id: null })).toBe('not-deployed');
    expect(appPreviewState({ ...running, desired_state: 'stopped' })).toBe('suspended');
  });

  test('a static App previews whatever desired_state says', () => {
    expect(appPreviewState({ ...running, desired_state: 'stopped', hosting_type: 'static' })).toBe(
      'live',
    );
  });

  test('no preview capability, display.preview none, or no URL is unavailable', () => {
    expect(appPreviewState({ ...running, capabilities: [] })).toBe('unavailable');
    expect(appPreviewState({ ...running, capabilities: undefined })).toBe('unavailable');
    expect(appPreviewState({ ...running, display: { preview: 'none' } })).toBe('unavailable');
    expect(appPreviewState({ ...running, url: '' })).toBe('unavailable');
  });

  test('an external App that allows framing is live without a deployment', () => {
    expect(
      appPreviewState({
        ...running,
        active_deployment_id: null,
        external_url: 'https://example.invalid',
      }),
    ).toBe('live');
    expect(
      appPreviewState({
        ...running,
        active_deployment_id: null,
        external_url: 'https://example.invalid',
        capabilities: [],
      }),
    ).toBe('unavailable');
  });
});

describe('createPreviewSlots', () => {
  test('the first three askers hold a slot, the fourth waits', () => {
    const slots = createPreviewSlots(3);
    ['a', 'b', 'c', 'd'].forEach((id) => slots.want(id));
    expect(['a', 'b', 'c', 'd'].map((id) => slots.granted(id))).toEqual([true, true, true, false]);
  });

  test('a dropped slot goes to the oldest waiter', () => {
    const slots = createPreviewSlots(3);
    ['a', 'b', 'c', 'd', 'e'].forEach((id) => slots.want(id));
    slots.drop('b');
    expect(slots.granted('d')).toBe(true);
    expect(slots.granted('e')).toBe(false);
    expect(slots.granted('b')).toBe(false);
  });

  test('asking twice keeps the original place', () => {
    const slots = createPreviewSlots(1);
    slots.want('a');
    slots.want('b');
    slots.want('a');
    expect(slots.granted('a')).toBe(true);
    expect(slots.granted('b')).toBe(false);
  });

  test('listeners hear changes only, and unsubscribe', () => {
    const slots = createPreviewSlots(3);
    let calls = 0;
    const off = slots.subscribe(() => calls++);
    slots.want('a');
    slots.want('a');
    slots.drop('missing');
    slots.drop('a');
    expect(calls).toBe(2);
    off();
    slots.want('b');
    expect(calls).toBe(2);
  });
});

describe('allowPreviewNavigation', () => {
  test('the first load follows its redirects', () => {
    expect(allowPreviewNavigation(false, true)).toBe(true);
    expect(allowPreviewNavigation(false, undefined)).toBe(true);
  });

  test('after the first load, the top frame stays put; subframes load', () => {
    expect(allowPreviewNavigation(true, true)).toBe(false);
    expect(allowPreviewNavigation(true, undefined)).toBe(false);
    expect(allowPreviewNavigation(true, false)).toBe(true);
  });
});

describe('PREVIEW_INJECTED_JS', () => {
  test('sets the desktop viewport width and parses as a script', () => {
    expect(PREVIEW_INJECTED_JS).toContain(`width=${PREVIEW_VIEWPORT_WIDTH}`);
    expect(() => new Function(PREVIEW_INJECTED_JS)).not.toThrow();
  });
});

describe('PREVIEW_CONTENT_JS', () => {
  /** Runs the script against a stub page; timers and `load` fire at once. */
  function check(body: { text: string; media?: boolean } | null, readyState = 'complete') {
    const posted: string[] = [];
    const document = {
      readyState,
      body: body && { innerText: body.text, querySelector: () => (body.media ? {} : null) },
    };
    const window = {
      ReactNativeWebView: { postMessage: (message: string) => posted.push(message) },
      addEventListener: (_event: string, listener: () => void) => listener(),
    };
    new Function('document', 'window', 'setTimeout', PREVIEW_CONTENT_JS)(document, window, (run: () => void) => run());
    return posted;
  }

  test('a page with text or a picture has content', () => {
    expect(check({ text: 'Quarterly plan' })).toEqual(['content']);
    expect(check({ text: '  ', media: true })).toEqual(['content']);
  });
  test('an empty body, or no body, is empty', () => {
    expect(check({ text: ' \n ' })).toEqual(['empty']);
    expect(check(null)).toEqual(['empty']);
  });
  test('a page still loading is checked on load', () => {
    expect(check({ text: 'Drawn by a script' }, 'loading')).toEqual(['content']);
  });
});

test('rawCapturePixels reads the pixels after the size header', () => {
  const blank = `2:1|${btoa(String.fromCharCode(255, 255, 255, 255, 255, 255, 255, 255))}`;
  const page = `2:1|${btoa(String.fromCharCode(255, 255, 255, 255, 0, 0, 0, 255))}`;
  expect([...rawCapturePixels(page)]).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
  expect(isBlankSnapshot(rawCapturePixels(blank))).toBe(true);
  expect(isBlankSnapshot(rawCapturePixels(page))).toBe(false);
});

describe('isBlankSnapshot', () => {
  test('treats empty, missing, single-pixel, and flat buffers as blank', () => {
    expect(isBlankSnapshot(null)).toBe(true);
    expect(isBlankSnapshot(undefined)).toBe(true);
    expect(isBlankSnapshot(new Uint8Array(0))).toBe(true);
    expect(isBlankSnapshot(new Uint8Array([255, 255, 255, 255]))).toBe(true);
    expect(isBlankSnapshot(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]))).toBe(true);
  });

  test('detects non-blank pixels in small and large strided buffers', () => {
    expect(isBlankSnapshot(new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]))).toBe(false);

    // 1024x640 RGBA buffer (~2.6M bytes) — flat is blank, drawn block is non-blank.
    const large = new Uint8Array(1024 * 640 * 4);
    large.fill(255);
    expect(isBlankSnapshot(large)).toBe(true);

    // Paint a small drawn band near the center.
    const bandStart = 1024 * 320 * 4;
    for (let i = 0; i < 4000; i += 4) {
      large[bandStart + i] = 12;
      large[bandStart + i + 1] = 34;
      large[bandStart + i + 2] = 56;
    }
    expect(isBlankSnapshot(large)).toBe(false);

    // Paint only the last pixel in a large buffer.
    large.fill(255);
    large[large.length - 4] = 0;
    expect(isBlankSnapshot(large)).toBe(false);
  });
});

describe('PREVIEW_CONTENT_JS: the whole page is in view first', () => {
  /** A page whose zoom follows the viewport rule from the `obeys`th rule on. */
  function run(obeys: number, metas: { content: string }[] = []) {
    const posted: string[] = [];
    const rules: string[] = [];
    const view = { width: 200, scale: 1 };
    const element = (entry: { content: string }) => ({
      setAttribute: (_: string, value: string) => {
        entry.content = value;
        rules.push(value);
        if (rules.length < obeys) return;
        view.scale = Number(/initial-scale=([\d.]+)/.exec(value)?.[1]);
        view.width = 200 / view.scale;
      },
    });
    const document = {
      readyState: 'complete',
      body: { innerText: 'text', querySelector: () => null },
      head: { appendChild: () => metas.push({ content: '' }) },
      querySelectorAll: () => metas.map(element),
      createElement: () => element({ content: '' }),
    };
    const window = { visualViewport: view, ReactNativeWebView: { postMessage: (m: string) => posted.push(m) } };
    new Function('document', 'window', 'setTimeout', PREVIEW_CONTENT_JS)(document, window, (fn: () => void) => fn());
    return { posted, rules, view };
  }

  test('a page at full size is zoomed out before it is reported', () => {
    const { posted, rules, view } = run(1, [{ content: 'width=device-width, initial-scale=1' }]);
    expect(rules).toHaveLength(1);
    expect(view.width).toBeGreaterThan(PREVIEW_VIEWPORT_WIDTH * 0.95);
    expect(posted).toEqual(['content']);
  });

  test('a page with no viewport tag gets one', () => {
    expect(run(1).view.width).toBeGreaterThan(PREVIEW_VIEWPORT_WIDTH * 0.95);
  });

  test('a page that never zooms is still reported, once', () => {
    const { posted, rules } = run(Infinity, [{ content: '' }]);
    expect(rules).toHaveLength(5);
    expect(posted).toEqual(['content']);
  });
});
