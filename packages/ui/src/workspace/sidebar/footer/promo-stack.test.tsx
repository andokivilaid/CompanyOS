import { afterAll, afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { PromoCard } from './promo-stack';

const browser = new Window({ url: 'http://localhost' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  localStorage: browser.localStorage,
  HTMLElement: browser.HTMLElement,
  Element: browser.Element,
  Node: browser.Node,
  NodeFilter: browser.NodeFilter,
  MutationObserver: browser.MutationObserver,
  Event: browser.Event,
  CustomEvent: browser.CustomEvent,
  HTMLInputElement: browser.HTMLInputElement,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

const { PromoStack } = await import('./promo-stack');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);

let closed = 0;
const card = (id: PromoCard['id']): PromoCard => ({
  id,
  title: `${id} title`,
  description: `${id} text`,
  cta: `${id} go`,
  onClick: () => {},
});
const show = (...ids: PromoCard['id'][]) =>
  act(async () =>
    root.render(
      <IntlTestProvider>
        <PromoStack cards={ids.map(card)} onClose={() => closed++} />
      </IntlTestProvider>,
    ),
  );
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const press = (name: string) => act(async () => button(name)!.click());
const front = () => host.querySelector('[data-promo]:not([inert])')?.getAttribute('data-promo');

afterEach(async () => {
  closed = 0;
  await act(async () => root.render(null));
});

afterAll(async () => {
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test('the arrow turns the stack and comes round to the first card', async () => {
  await show('desktop', 'phone', 'mcp');
  expect(front()).toBe('desktop');
  await press('Next');
  expect(front()).toBe('phone');
  await press('Next');
  await press('Next');
  expect(front()).toBe('desktop');
  expect(closed).toBe(0);
});

test('the X puts the whole stack away with one press', async () => {
  await show('desktop', 'phone');
  await press('Put away');
  expect(closed).toBe(1);
});

test('one card has no arrow, and no card draws nothing', async () => {
  await show('mcp');
  expect(button('Next')).toBeNull();
  await show();
  expect(host.childElementCount).toBe(0);
});

test('when the front card leaves, the first one left stands in front', async () => {
  await show('desktop', 'phone');
  await press('Next');
  await show('desktop');
  expect(front()).toBe('desktop');
});
