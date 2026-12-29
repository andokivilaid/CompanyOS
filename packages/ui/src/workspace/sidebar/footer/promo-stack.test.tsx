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

// The fake browser throws when a running animation is cancelled, so every motion ends at once here.
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;

const { PromoStack } = await import('./promo-stack');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);

let closed: string[] = [];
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
        <PromoStack cards={ids.map(card)} onClose={(id) => closed.push(id)} />
      </IntlTestProvider>,
    ),
  );
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const press = (name: string) => act(async () => button(name)!.click());
const front = () => host.querySelector('[data-promo]:not([inert])')?.getAttribute('data-promo');

afterEach(async () => {
  closed = [];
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
  expect(closed).toEqual([]);
});

test('the X closes the front card alone, and the one behind it comes forward', async () => {
  await show('desktop', 'phone', 'mcp');
  await press('Put away');
  expect(closed).toEqual(['desktop']);
  await show('phone', 'mcp');
  expect(front()).toBe('phone');
});

test('after the arrow, the X closes the card in front and the next in turn follows', async () => {
  await show('desktop', 'phone', 'mcp');
  await press('Next');
  await press('Put away');
  expect(closed).toEqual(['phone']);
  await show('desktop', 'mcp');
  expect(front()).toBe('mcp');
});

test('two quick closes put away two cards, one each', async () => {
  await show('desktop', 'phone', 'mcp');
  await press('Put away');
  await show('phone', 'mcp');
  await press('Put away');
  expect(closed).toEqual(['desktop', 'phone']);
  await show('mcp');
  expect(front()).toBe('mcp');
});

test('one card has no arrow, and no card draws nothing', async () => {
  await show('mcp');
  expect(button('Next')).toBeNull();
  await show();
  await act(async () => void (await Bun.sleep(50)));
  expect(host.childElementCount).toBe(0);
});

test('when the front card leaves, the first one left stands in front', async () => {
  await show('desktop', 'phone');
  await press('Next');
  await show('desktop');
  expect(front()).toBe('desktop');
});
