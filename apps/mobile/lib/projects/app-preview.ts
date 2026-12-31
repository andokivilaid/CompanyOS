/**
 * The live preview on an App card (KRTX-2183) — the pure pieces, so `bun test`
 * covers them. The card itself is `components/pages/AppsPage.tsx`.
 *
 * Web frames the same App the same way (`apps/web/src/features/apps/app-preview.tsx`):
 * a short-lived access session URL, rendered at a desktop width and scaled
 * down into a fixed-ratio tile that takes no input. The App model carries no
 * thumbnail, so the preview is always live.
 */

import type { App } from '@kortix/sdk';

import { appStatus } from './apps';

/** What a card shows in its preview region. Only `live` loads anything. */
export type AppPreviewState = 'live' | 'denied' | 'not-deployed' | 'suspended' | 'unavailable';

/** One preview per release: a new deployment loads again. */
export const previewKey = (app: Pick<App, 'app_id' | 'active_deployment_id'>) =>
  `${app.app_id}:${app.active_deployment_id ?? 'none'}`;

/** At most this many preview WebViews exist at once. */
export const PREVIEW_CONCURRENCY = 3;
/** A preview that has not loaded by then shows its fallback for the rest of the visit. */
export const PREVIEW_TIMEOUT_MS = 10_000;
/** The page lays out at this CSS width (a desktop breakpoint) and is scaled to the card. */
export const PREVIEW_VIEWPORT_WIDTH = 1024;
/** The preview region's width / height: 16:10, the top of the page. */
export const PREVIEW_ASPECT = 16 / 10;

/**
 * May this card load a live preview? The same gates web's card uses
 * (`preloadApps`, `cardPreviewApp`), checked before any request:
 * - `viewer_can_access === false`: never mint an access session (it is a 403).
 * - not deployed, or suspended: nothing serves the URL, so no request.
 * - no `preview` capability (the access-session route answers 409), the App
 *   hides its card preview (`display.preview: 'none'`), or it has no URL.
 */
export function appPreviewState(
  app: Pick<
    App,
    | 'viewer_can_access'
    | 'active_deployment_id'
    | 'desired_state'
    | 'hosting_type'
    | 'capabilities'
    | 'display'
    | 'external_url'
    | 'url'
  >,
): AppPreviewState {
  if (app.viewer_can_access === false) return 'denied';
  if (!app.external_url) {
    const status = appStatus(app);
    if (status === 'Not deployed') return 'not-deployed';
    if (status === 'Suspended') return 'suspended';
  }
  if (!app.capabilities?.includes('preview')) return 'unavailable';
  if (app.display?.preview === 'none') return 'unavailable';
  if (!app.url && !app.external_url) return 'unavailable';
  return 'live';
}

/**
 * The preview slots: cards ask for one while they are on screen and give it
 * back when they leave. The first `cap` askers, in asking order, hold one; a
 * later asker waits until an earlier one gives its slot back. A card that
 * already holds a slot never loses it to a newer asker.
 */
export function createPreviewSlots(cap: number = PREVIEW_CONCURRENCY) {
  let queue: string[] = [];
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    want(id: string) {
      if (queue.includes(id)) return;
      queue = [...queue, id];
      notify();
    },
    drop(id: string) {
      if (!queue.includes(id)) return;
      queue = queue.filter((item) => item !== id);
      notify();
    },
    granted(id: string): boolean {
      const index = queue.indexOf(id);
      return index >= 0 && index < cap;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type PreviewSlots = ReturnType<typeof createPreviewSlots>;

/**
 * The preview follows the access-session redirects of its first load, then
 * stays on that page: a later top-frame navigation (a link, a script
 * redirect, a download) is refused. Subframes load freely. `isTopFrame` is
 * missing on some platforms; missing counts as the top frame.
 */
export function allowPreviewNavigation(loaded: boolean, isTopFrame: boolean | undefined): boolean {
  return !loaded || isTopFrame === false;
}

/**
 * Runs in the preview before the page's own scripts. It makes the page lay
 * out at `PREVIEW_VIEWPORT_WIDTH` (the WebView then scales it to the card:
 * WKWebView by the viewport rule, Android by `scalesPageToFit`; without
 * `minimum-scale` a small card stops at 0.25 and crops the page), and it turns
 * every permission prompt and popup into a quiet refusal: camera,
 * microphone, location, notifications, `window.open`.
 */
export const PREVIEW_INJECTED_JS = `(function () {
  var content = 'width=${PREVIEW_VIEWPORT_WIDTH}, minimum-scale=0.1';
  function fit() {
    var metas = document.querySelectorAll('meta[name="viewport"]');
    if (!metas.length) {
      var meta = document.createElement('meta');
      meta.name = 'viewport';
      (document.head || document.documentElement).appendChild(meta);
      metas = [meta];
    }
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', content);
  }
  try { fit(); document.addEventListener('DOMContentLoaded', fit); } catch (e) {}
  try {
    var refuse = function () { return Promise.reject(new Error('Not available in a preview')); };
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = refuse;
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition = function (ok, fail) { if (fail) fail({ code: 1, message: 'denied' }); };
      navigator.geolocation.watchPosition = function (ok, fail) { if (fail) fail({ code: 1, message: 'denied' }); return 0; };
    }
    if (window.Notification) window.Notification.requestPermission = function () { return Promise.resolve('denied'); };
    window.open = function () { return null; };
  } catch (e) {}
})();
true;`;

/**
 * Runs in a Library thumbnail after its page loads (KRTX-5421). A beat after
 * `load` (a script-drawn page draws then), it posts `content` when the body
 * holds text or a picture, and `empty` otherwise: an empty doc keeps the kind
 * glyph instead of showing a blank tile. Only these two exact messages count;
 * a page that posts its own message can at most change its own thumbnail.
 *
 * First it makes sure the whole width is in view. Android can lay the page out
 * before the viewport rule above arrives, and then keeps its first zoom: the
 * page shows cropped or at full size. The rule with an explicit
 * `initial-scale` makes it zoom again, at most `FIT_TRIES` times.
 */
const FIT_TRIES = 5;
export const PREVIEW_CONTENT_JS = `(function () {
  var tries = 0;
  function fit() {
    var view = window.visualViewport;
    if (!view || view.width >= ${PREVIEW_VIEWPORT_WIDTH * 0.95} || tries++ >= ${FIT_TRIES}) return check();
    var scale = view.width * view.scale / ${PREVIEW_VIEWPORT_WIDTH};
    var metas = document.querySelectorAll('meta[name="viewport"]');
    if (!metas.length) {
      var meta = document.createElement('meta');
      meta.name = 'viewport';
      (document.head || document.documentElement).appendChild(meta);
      metas = [meta];
    }
    for (var i = 0; i < metas.length; i++) {
      metas[i].setAttribute('content', 'width=${PREVIEW_VIEWPORT_WIDTH}, minimum-scale=0.1, initial-scale=' + (scale + tries / 10000));
    }
    setTimeout(fit, 150);
  }
  function check() {
    var body = document.body;
    var drawn = !!body && ((body.innerText || '').trim().length > 0 ||
      !!body.querySelector('img, svg, canvas, video, picture, iframe, object, embed'));
    window.ReactNativeWebView.postMessage(drawn ? 'content' : 'empty');
  }
  function later() { setTimeout(fit, 300); }
  if (document.readyState === 'complete') later(); else window.addEventListener('load', later);
})();
true;`;

/** A Library thumbnail captures its page this long after the page reports content: the shown frame has painted by then. */
export const SNAPSHOT_DELAY_MS = 300;

/** Target number of pixels sampled when checking whether a captured thumbnail is flat/blank. */
const BLANK_SAMPLE_BUDGET = 3500;

/** The pixels of an Android raw capture: base64 after a `width:height|` header. */
export function rawCapturePixels(raw: string): Uint8Array {
  const bytes = atob(raw.slice(raw.indexOf('|') + 1));
  return Uint8Array.from(bytes, (char) => char.charCodeAt(0));
}

/**
 * Is a captured thumbnail blank? `pixels` is the capture's raw pixels, 4
 * channels each. A page that reported content is never one flat colour, so a
 * flat capture is a failed one (a WebView the platform drew empty): the tile
 * keeps its live page instead.
 *
 * Samples with an odd stride (~3,500 pixels across the buffer instead of
 * scanning millions of RGBA bytes synchronously on the JS thread) so power-of-two
 * widths do not lock onto a single column. Small buffers (<= 3,500 pixels) check
 * every pixel.
 */
export function isBlankSnapshot(pixels: ArrayLike<number> | null | undefined): boolean {
  if (!pixels || pixels.length < 4) return true;
  const pixelCount = Math.floor(pixels.length / 4);
  if (pixelCount <= 1) return true;
  const rawStride = Math.max(1, Math.floor(pixelCount / BLANK_SAMPLE_BUDGET));
  const pixelStride = rawStride > 1 ? rawStride | 1 : 1;
  const byteStride = pixelStride * 4;
  const r0 = pixels[0];
  const g0 = pixels[1];
  const b0 = pixels[2];
  const a0 = pixels[3];
  const limit = pixelCount * 4;
  for (let i = byteStride; i < limit; i += byteStride) {
    if (
      pixels[i] !== r0 ||
      pixels[i + 1] !== g0 ||
      pixels[i + 2] !== b0 ||
      pixels[i + 3] !== a0
    ) {
      return false;
    }
  }
  const last = limit - 4;
  if (
    pixels[last] !== r0 ||
    pixels[last + 1] !== g0 ||
    pixels[last + 2] !== b0 ||
    pixels[last + 3] !== a0
  ) {
    return false;
  }
  return true;
}
