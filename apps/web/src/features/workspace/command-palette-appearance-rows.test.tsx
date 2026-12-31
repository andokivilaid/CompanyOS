// Theme and wallpaper rows render in two places: on the root page, for a query
// that names one, and in their own sub-command palettes. Both places show the
// same row, pick the same choice, and preview only where the page asks for it.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import enMessages from '../../../translations/en.json';

const win = new Window({ url: 'http://localhost/' });
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location,
  localStorage: win.localStorage, getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globals) || key.endsWith('Event'))) globals[key] = Reflect.get(win, key);
}

const navigation = await import('next/navigation');
const auth = await import('@/features/providers/auth-provider');
mock.module('next/navigation', () => ({
  ...navigation,
  usePathname: () => '/', useParams: () => ({}), useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }),
}));
mock.module('@/features/providers/auth-provider', () => ({ ...auth, useAuth: () => ({ user: { id: 'u1' } }) }));
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { useUserPreferencesStore } = await import('@kortix/ui/internal/stores/user-preferences-store');
const { WALLPAPERS } = await import('@kortix/ui/theme');
const { NextIntlClientProvider } = await import('next-intl');
const { ThemeProvider } = await import('next-themes');
const { createRoot } = await import('react-dom/client');
const { INTERFACE_THEME_OPTIONS } = await import('@/features/layout/interface-theme');
const { CommandPalette } = await import('./command-palette');

let root: Root | undefined;
beforeEach(() => {
  localStorage.setItem('theme', 'dark');
  useUserPreferencesStore.getState().patchPreferences({ darkTheme: 'dark', lightTheme: 'light', wallpaperId: 'dither' });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function openPalette(query: string) {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={enMessages}>
      <ThemeProvider attribute="class">
        <QueryClientProvider client={client}>
          <TooltipProvider><CommandPalette initialOpen initialQuery={query} /></TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </NextIntlClientProvider>,
  ));
}

/** The rows under one group heading, top to bottom. */
function rowsUnder(heading: string) {
  const group = [...document.querySelectorAll<HTMLElement>('[cmdk-group]')]
    .find((el) => el.querySelector('[cmdk-group-heading]')?.textContent === heading);
  return [...(group?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
}
const label = (row: HTMLElement) => row.querySelector('.flex-1')?.textContent;
const labels = (heading: string) => rowsUnder(heading).map(label);
const row = (heading: string, name: string) => rowsUnder(heading).find((el) => label(el) === name);
/** A row's whole markup, without what depends on its position or the highlight. */
function markup(heading: string, name: string) {
  const copy = row(heading, name)?.cloneNode(true) as HTMLElement | undefined;
  for (const attribute of ['id', 'aria-selected', 'data-selected']) copy?.removeAttribute(attribute);
  return copy?.outerHTML;
}
/** The rows that carry the "active" check after their label. */
const checked = (heading: string) => rowsUnder(heading).filter((el) => el.lastElementChild?.tagName === 'svg').map(label);
async function press(key: string) {
  const input = document.querySelector('[cmdk-input]');
  await act(async () => input?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
}
/** Opens a sub-command palette from the root page, then clears its query. */
async function openPage(opener: 'Appearance' | 'Wallpaper') {
  await openPalette(opener);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => label(el) === opener);
  await act(async () => option?.click());
}

describe('theme rows', () => {
  test('the root page caps the themes a query names; the Appearance page lists all', async () => {
    await openPalette('dark');
    expect(rowsUnder('Themes')).toHaveLength(5);
    expect(labels('Themes')).toContain('Dark Theme');
    await act(async () => root?.unmount());
    await openPage('Appearance');
    expect(rowsUnder('Themes')).toHaveLength(INTERFACE_THEME_OPTIONS.length);
  });

  test('a theme is the same row on both pages: swatch, label, check on the active one', async () => {
    await openPalette('kortix dark');
    const active = markup('Themes', 'Dark Theme');
    expect(checked('Themes')).toEqual(['Dark Theme']);
    await act(async () => root?.unmount());
    await openPalette('kortix light');
    const inactive = markup('Themes', 'Light Theme');
    expect(checked('Themes')).toEqual([]);
    await act(async () => root?.unmount());

    await openPage('Appearance');
    expect(checked('Themes')).toEqual(['Dark Theme']);
    expect(rowsUnder('Themes').every((el) => el.firstElementChild?.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(active).toContain('data-value="');
    expect(markup('Themes', 'Dark Theme')).toBe(active);
    expect(markup('Themes', 'Light Theme')).toBe(inactive);
  });

  test.each([
    ['root', () => openPalette('kortix light')],
    ['Appearance', () => openPage('Appearance')],
  ])('%s: picking a theme applies it and closes the palette', async (_page, open) => {
    await open();
    await act(async () => row('Themes', 'Light Theme')?.click());
    expect(localStorage.getItem('theme')).toBe('light');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test('the Appearance page previews the highlighted theme and puts the saved one back', async () => {
    await openPage('Appearance');
    const html = document.documentElement;
    expect(html.classList.contains('dark')).toBe(true);
    // The page opens on the Wallpaper row; System is next, Light Theme after it.
    await press('ArrowDown');
    await press('ArrowDown');
    expect(row('Themes', 'Light Theme')?.getAttribute('data-selected')).toBe('true');
    expect(html.classList.contains('light')).toBe(true);
    expect(localStorage.getItem('theme')).toBe('dark');
    await press('ArrowUp');
    await press('ArrowUp');
    expect(html.classList.contains('dark')).toBe(true);
  });

  test('the root page never previews a highlighted theme', async () => {
    await openPalette('kortix light');
    await press('ArrowDown');
    await press('ArrowUp');
    expect(row('Themes', 'Light Theme')?.getAttribute('data-selected')).toBe('true');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });
});

describe('wallpaper rows', () => {
  test('the root page caps the wallpapers a query names; the Wallpaper page lists all', async () => {
    await openPalette('background');
    expect(rowsUnder('Wallpapers')).toHaveLength(5);
    await act(async () => root?.unmount());
    await openPage('Wallpaper');
    expect(labels('Wallpapers')).toEqual(WALLPAPERS.map((wallpaper) => wallpaper.name));
  });

  test('a wallpaper is the same row on both pages: icon, label, check on the active one', async () => {
    await openPalette('dither');
    const active = markup('Wallpapers', 'Dither');
    expect(checked('Wallpapers')).toEqual(['Dither']);
    await act(async () => root?.unmount());
    await openPalette('blank');
    const inactive = markup('Wallpapers', 'Blank');
    expect(checked('Wallpapers')).toEqual([]);
    await act(async () => root?.unmount());

    await openPage('Wallpaper');
    expect(checked('Wallpapers')).toEqual(['Dither']);
    expect(rowsUnder('Wallpapers').every((el) => el.firstElementChild?.tagName === 'svg')).toBe(true);
    expect(active).toContain('data-value="');
    expect(markup('Wallpapers', 'Dither')).toBe(active);
    expect(markup('Wallpapers', 'Blank')).toBe(inactive);
  });

  test.each([
    ['root', () => openPalette('blank')],
    ['Wallpaper', () => openPage('Wallpaper')],
  ])('%s: picking a wallpaper saves it and closes the palette', async (_page, open) => {
    await open();
    await act(async () => row('Wallpapers', 'Blank')?.click());
    expect(useUserPreferencesStore.getState().preferences.wallpaperId).toBe('blank');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test('the Wallpaper page says so when no wallpaper matches', async () => {
    await openPage('Wallpaper');
    const input = document.querySelector<HTMLInputElement>('[cmdk-input]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'zzz');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rowsUnder('Wallpapers')).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('zzz');
  });
});
