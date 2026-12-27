import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'Range', 'getComputedStyle'] as const) {
  const value = key === 'window' ? browser : key === 'getComputedStyle' ? browser.getComputedStyle.bind(browser) : browser[key];
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true });

const { AgentInstructions } = await import('./agent-instructions');

let root: Root | null = null;
afterEach(async () => act(async () => root?.unmount()));

// A reader's instructions load after the page: `useEditor` replaces the editor
// in the same commit, and the reload effect still holds the destroyed one.
test('instructions that load after the page mounted show, not the error page', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const view = createRoot(host);
  root = view;
  await act(async () => view.render(<AgentInstructions value={null} />));
  await act(async () => view.render(<AgentInstructions value="Synthetic instructions." />));
  expect(host.querySelector('.ProseMirror')?.textContent).toBe('Synthetic instructions.');
  await act(async () => view.render(<AgentInstructions value="Changed elsewhere." />));
  expect(host.querySelector('.ProseMirror')?.textContent).toBe('Changed elsewhere.');
});
