import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const win = new Window();
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  navigator: { value: win.navigator, configurable: true },
  HTMLElement: { value: win.HTMLElement, configurable: true },
  SVGElement: { value: win.SVGElement, configurable: true },
  requestAnimationFrame: { value: (run: FrameRequestCallback) => setTimeout(() => run(performance.now()), 0), configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

// Motion picks its frame loop when it loads, so it loads after the globals.
const { m } = await import('motion/react');
const { useInTooltipGroup } = await import('./tooltip');
const { InteractionProvider } = await import('./interaction-provider');
const { UiHostProvider, UiProvider } = await import('../providers/ui-provider');
await import('../providers/motion-features'); // UiProvider's lazy chunk, already in the module cache

let root: Root;
afterEach(() => act(() => root.unmount()));

/** The opacity a `m.div` reaches once its zero-length fade-in has run. */
async function fadeIn(wrap: (child: ReactNode) => ReactNode) {
  const host = document.createElement('div');
  root = createRoot(host);
  let grouped: boolean | undefined;
  function Probe() {
    grouped = useInTooltipGroup();
    return <m.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0 }} />;
  }
  await act(async () => root.render(wrap(<Probe />)));
  await act(() => new Promise((done) => setTimeout(done, 50)));
  return { opacity: host.querySelector('div')?.style.opacity, grouped };
}

test('under UiHostProvider the engine comes from InteractionProvider', async () => {
  expect(await fadeIn((child) => <UiHostProvider>{child}</UiHostProvider>)).toEqual({
    opacity: '0',
    grouped: false,
  });
  act(() => root.unmount());
  expect(
    await fadeIn((child) => (
      <UiHostProvider>
        <InteractionProvider>{child}</InteractionProvider>
      </UiHostProvider>
    )),
  ).toEqual({ opacity: '1', grouped: true });
});

test('UiProvider alone still brings the engine', async () => {
  expect((await fadeIn((child) => <UiProvider>{child}</UiProvider>)).opacity).toBe('1');
});
