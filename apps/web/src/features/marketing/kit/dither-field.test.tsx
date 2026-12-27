// KRTX-4536: `DitherField` (and the `DitherIcon` prototype) treated any truthy
// `canvas.getContext('webgl')` return as a usable WebGL context. Some client
// environments (anti-fingerprinting extensions, automation browsers) return a
// truthy stub without WebGL methods, so `gl.createProgram()` threw a TypeError
// inside the effect and React captured it up to `app/[locale]/error.tsx` —
// the whole pricing page replaced by the error boundary for a decorative
// background (Better Stack pattern 929ef7b0…, transaction /pricing).
// The fix checks the API surface before using it: without a real WebGL
// context the canvas stays empty, the documented degradation.
//
// KRTX-6059: a stub can also implement only SOME of the API. One had
// `createProgram` but no `uniform3f`, passed a check of `createProgram` alone and
// replaced the landing page with the error page. A context lost before or during
// setup can do the same: some browsers then return null from the create calls.
// The partial-context tests record the methods a canvas calls to mount, draw and
// unmount, then remove them one at a time, so a new WebGL call on that path fails
// here until `openWebgl` checks for it.
//
// Harness: happy-dom globals, then the components via dynamic import, then createRoot
// under `act`, with a boundary that stands in for `app/[locale]/error.tsx`.
import { afterEach, describe, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
// `DitherIcon`'s paint loop and every remount path ride rAF; happy-dom has none.
// A throw inside a frame is outside React: collect it, the boundary never sees it.
const frameErrors: unknown[] = [];
globals.requestAnimationFrame = (cb: (now: number) => void) =>
  setTimeout(() => {
    try {
      cb(performance.now());
    } catch (error) {
      frameErrors.push(error);
    }
  }, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
globals.getComputedStyle = win.getComputedStyle.bind(win);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}

const { DitherField } = await import('./dither-field');
const { DitherIcon } = await import('@/features/marketing/landing-sections/dither-icon.prototype');
const { StretchFooter } = await import('@/features/marketing/one-prompt/stretch-footer');
const { Users } = await import('@phosphor-icons/react');

/** Stands in for `app/[locale]/error.tsx`: when a child error reaches it, the
 * page content is replaced — exactly what prod logged as `[Kortix Home Error]`. */
class RouteBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state: { failed: boolean } = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <div data-testid="route-error">error page</div> : this.props.children;
  }
}

let root: Root;
let host: HTMLElement;
const realGetContext = win.HTMLCanvasElement.prototype.getContext;
// happy-dom's getContext signature admits no WebGL return; the stub's RUNTIME
// shape is the point — truthy, without WebGL methods.
type HappyContext = NonNullable<ReturnType<typeof realGetContext>>;
const stubContext = {} as HappyContext;

async function mount(children: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<RouteBoundary>{children}</RouteBoundary>));
}

/** A working WebGL context, minus the `missing` method; `nullOn` returns null. Records every method called. */
function fakeWebgl({ missing, nullOn }: { missing?: string; nullOn?: string } = {}) {
  const called = new Set<string>();
  const context = new Proxy({} as HappyContext, {
    get(_target, name) {
      if (typeof name !== 'string' || name === missing) return undefined;
      if (name === name.toUpperCase()) return 1; // gl.TRIANGLES and the other constants
      return (first: unknown) => {
        called.add(name);
        if (!first && (name === 'shaderSource' || name === 'attachShader')) throw new TypeError(`${name}: argument 1 is null`);
        return name === nullOn ? null : {};
      };
    },
  });
  return { context, called };
}

/** Mounts, draws a frame and unmounts under the boundary. Returns what went wrong, if anything. */
async function lifecycleError(children: React.ReactNode, context: HappyContext) {
  // '2d' stays null: only the WebGL canvas is under test.
  win.HTMLCanvasElement.prototype.getContext = (type: string) => (type === 'webgl' ? context : null);
  frameErrors.length = 0;
  await mount(children);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const canvasStays = host.querySelector('canvas') !== null;
  await act(async () => root.render(<RouteBoundary>{null}</RouteBoundary>));
  const failed = !canvasStays || document.querySelector('[data-testid="route-error"]') !== null || frameErrors.length > 0;
  await act(async () => root.unmount());
  host.remove();
  return failed;
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  win.HTMLCanvasElement.prototype.getContext = realGetContext;
});

describe('DitherField degraded WebGL', () => {
  test('a truthy stub context without WebGL methods does not pop the route error boundary', async () => {
    // The prod environment: getContext('webgl') hands back an object with no
    // WebGL methods.
    win.HTMLCanvasElement.prototype.getContext = () => stubContext;

    await mount(<DitherField className="h-40 w-full" />);

    expect(document.querySelector('[data-testid="route-error"]')).toBeNull();
    expect(host.querySelector('canvas')).not.toBeNull();
  });

  test('a real no-WebGL browser (null context) still renders the empty canvas', async () => {
    win.HTMLCanvasElement.prototype.getContext = () => null;

    await mount(<DitherField className="h-40 w-full" />);

    expect(document.querySelector('[data-testid="route-error"]')).toBeNull();
    expect(host.querySelector('canvas')).not.toBeNull();
  });
});

describe('DitherIcon prototype degraded WebGL', () => {
  test('a truthy stub context without WebGL methods does not pop the route error boundary', async () => {
    win.HTMLCanvasElement.prototype.getContext = () => stubContext;

    await mount(
      <DitherIcon icon={Users} mode="users" palette={['#111', '#333', '#666', '#999']} active />,
    );

    expect(document.querySelector('[data-testid="route-error"]')).toBeNull();
    expect(host.querySelector('canvas')).not.toBeNull();
  });
});

const CANVASES: [string, React.ReactNode][] = [
  ['DitherField', <DitherField key="field" palette={['#111111', '#333333', '#666666', '#999999']} />],
  ['DitherIcon', <DitherIcon key="icon" icon={Users} mode="users" palette={['#111', '#333', '#666', '#999']} active />],
  ['StretchFooter', <StretchFooter key="footer" prompt="prompt" />],
];

describe.each(CANVASES)('%s with a partial WebGL context', (_name, canvas) => {
  test('a context that lacks any one of the methods it calls leaves the page up', async () => {
    const complete = fakeWebgl();
    expect(await lifecycleError(canvas, complete.context)).toBe(false);
    // The complete context really drew, so `called` holds what it needs.
    expect(complete.called).toContain('drawArrays');

    const crashedWithout: string[] = [];
    for (const missing of complete.called) {
      if (await lifecycleError(canvas, fakeWebgl({ missing }).context)) crashedWithout.push(missing);
    }
    expect(crashedWithout).toEqual([]);
  });

  test.each(['createProgram', 'createShader'])('a context lost during setup, null from %s, leaves the page up', async (call) => {
    expect(await lifecycleError(canvas, fakeWebgl({ nullOn: call }).context)).toBe(false);
  });
});
