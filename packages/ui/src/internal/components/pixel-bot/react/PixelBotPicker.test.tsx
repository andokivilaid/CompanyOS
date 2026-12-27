import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { PixelBotCustomizer } from './PixelBotPicker';

describe('the agent avatar picker never says bot', () => {
  const markup = renderToStaticMarkup(<PixelBotCustomizer slug="product-designer" onChange={() => {}} />);
  const visible = [
    ...[...markup.matchAll(/>([^<]+)</g)].map((m) => m[1]),
    ...[...markup.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map((m) => m[1]),
  ];

  test('its tabs are Characters and Icons, and the shape grid is named for the character', () => {
    expect(visible).toContain('Characters');
    expect(visible).toContain('Icons');
    expect(visible).toContain('Character shape');
  });

  test('no label, tab or accessible name says bot', () => {
    expect(visible.filter((text) => /\bbots?\b/i.test(text))).toEqual([]);
  });
});

test('the Characters tab loads neither the full icon registry nor the fill paths', () => {
  expect(require.cache[require.resolve('../../../../primitives/glyph-registry')]).toBeUndefined();
  expect(require.cache[require.resolve('../../../../primitives/glyph-paths.generated')]).toBeUndefined();
});
