/**
 * The app link card: keyboard focus on a compact app link opens it, Escape
 * closes it, and the anchor keeps its own destination. Runs against `happy-dom`.
 */
import { afterEach, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ url: 'https://app.example.test/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'navigator', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle']) {
  globals[key] = key === 'window' ? win : (win as unknown as Record<string, unknown>)[key];
}

const { IntlTestProvider } = await import('../test-utils/intl');
const { UnifiedMarkdown } = await import('./unified-markdown');

const HREF = 'https://github.com/example/project/pull/123';
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
});

test('focus opens the card with kind, number, repository, URL and actions; Escape closes it', async () => {
  jest.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () =>
    root!.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <UnifiedMarkdown trust="untrusted" content={`See ${HREF}`} />
      </IntlTestProvider>,
    ),
  );
  const anchor = host.querySelector(`a[href="${HREF}"]`) as unknown as HTMLAnchorElement;
  expect(anchor.getAttribute('target')).toBe('_blank');
  expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
  expect(anchor.hasAttribute('title')).toBe(false);

  await act(async () => {
    anchor.focus();
    jest.advanceTimersByTime(400);
  });
  const card = document.querySelector('[data-slot="hover-card-content"]');
  expect(card).not.toBeNull();
  const text = card!.textContent ?? '';
  expect(text).toContain('Pull request');
  expect(text).toContain('#123');
  expect(text).toContain('example/project');
  expect(text).toContain(HREF);
  // Information only: nothing in the card takes focus, so Tab never strands a control.
  expect(card!.querySelector('a, button, [tabindex]')).toBeNull();

  await act(async () => {
    anchor.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event);
    jest.advanceTimersByTime(400);
  });
  expect(document.querySelector('[data-slot="hover-card-content"]')).toBeNull();
});
