import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  KeyboardEvent: win.KeyboardEvent,
  document: win.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});

mock.module('@/features/marketing/how-it-work/step/step-source-of-truth', () => ({
  StepSourceOfTruth: () => null,
}));
const pending = new Promise(() => {});
mock.module('@/features/marketing/how-it-work/step/step-connectors', () => ({
  StepConnectors() {
    throw pending;
  },
}));

const { HowItWorksTabs } = await import('./how-it-works-tabs');

test('a pending panel never hides the focused tab behind the page fallback', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(() =>
      root.render(
        <Suspense fallback="Loading page">
          <HowItWorksTabs />
        </Suspense>,
      ),
    );
    const source = host.querySelector('button')!;
    source.focus();
    await act(() => {
      source.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(host.textContent).not.toContain('Loading page');
    expect(document.activeElement?.id).toBe('how-tab-context');
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
