import { describe, expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '../../../translations/en.json';

import { ADDRESS_PILL_CLASS, SESSION_BAR_CLASS } from '@kortix/ui/apps';

import { AppTitleBar } from './app-detail';

/**
 * The open App's title bar is the web viewer's chrome: the same bar, the same
 * address pill, the same `secondary` `size-8` buttons. `apps/web` has no DOM
 * testing library, so this asserts what each state renders.
 */

const noop = () => {};

const render = (over: Partial<ComponentProps<typeof AppTitleBar>> = {}) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <AppTitleBar
        name="Seed App"
        status={{ live: true, label: 'Running', dot: 'bg-kortix-green' }}
        tabs={null}
        notice={null}
        onNotice={noop}
        refreshing={false}
        onRefresh={noop}
        openUrl={{ href: 'https://seed.apps.kortix.com/', host: 'seed.apps.kortix.com' }}
        onSettings={noop}
        onClose={noop}
        {...over}
      />
    </NextIntlClientProvider>,
  );

/** The class attribute of the element whose `aria-label` is `label`. */
function classOf(html: string, label: string): string | null {
  const tag = html.match(new RegExp(`<(?:button|a)\\b[^>]*aria-label="${label}"[^>]*>`))?.[0];
  return tag?.match(/class="([^"]*)"/)?.[1] ?? null;
}

const has = (classes: string, wanted: string) =>
  wanted.split(' ').every((name) => classes.split(' ').includes(name));

describe('AppTitleBar', () => {
  test('is drawn in the session bar with the web viewer address pill', () => {
    const html = render();
    const header = html.match(/<header class="([^"]*)"/)?.[1] ?? '';
    expect(has(header, SESSION_BAR_CLASS)).toBe(true);
    // The pill reads like a browser tab: the App's icon, its name, then the state dot.
    expect(html).toContain(`<div class="${ADDRESS_PILL_CLASS}"><span data-slot="app-icon"`);
    expect(html).toMatch(/>Seed App<\/h2><span aria-hidden="true" class="size-1\.5 shrink-0 rounded-full bg-kortix-green">/);
  });


  test('a tab with no page has no Refresh and no Open; a viewer with nothing to configure has no Settings', () => {
    const html = render({ refreshing: null, openUrl: null, onSettings: null });
    expect(classOf(html, 'Refresh preview')).toBeNull();
    expect(classOf(html, 'Open in a new tab')).toBeNull();
    expect(classOf(html, 'Settings')).toBeNull();
    expect(classOf(html, 'Close')).not.toBeNull();
  });

  test('Refresh is disabled while the App reloads', () => {
    expect(render({ refreshing: true })).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Refresh preview"/);
  });

  test('the status word shows only when the App is not running', () => {
    expect(render()).toContain('<span class="sr-only">Running</span>');
    const external = render({
      status: { live: false, label: 'External', dot: 'bg-muted-foreground/50' },
    });
    expect(external).toContain('>External</span>');
    expect(external).not.toContain('sr-only');
  });

  test('a failed deploy shows its badge, and child-App tabs render in the bar', () => {
    const html = render({
      notice: { label: 'Update failed', tone: 'destructive' },
      tabs: <div data-testid="child-tabs" />,
    });
    expect(html).toMatch(/<button type="button" class="shrink-0">.*Update failed.*<\/button>/);
    expect(html).toContain('data-testid="child-tabs"');
  });
});
