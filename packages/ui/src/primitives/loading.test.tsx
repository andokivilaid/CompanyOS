import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';

import Loading from './loading';

const source = readFileSync(fileURLToPath(new URL('./loading.tsx', import.meta.url)), 'utf8');
// The spinner keyframes and classes moved to @kortix/ui theme.css.
const css = ['../styles/theme.css', '../styles/tokens.css']
  .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
  .join('\n');

describe('Loading spokes variant', () => {
  test('the CSS step count matches the number of spokes drawn', () => {
    // These two numbers live in different files and must agree: steps(N) is
    // what lands each frame exactly one spoke on. Let them drift and the wheel
    // stops between positions — the tick becomes a stutter. Nothing else
    // catches this: it typechecks fine and renders fine, it just looks wrong.
    const spokes = Number(source.match(/const SPOKE_COUNT = (\d+)/)?.[1]);
    const steps = Number(css.match(/animation: spinner-spokes [\d.]+s steps\((\d+)\)/)?.[1]);

    expect(spokes).toBeGreaterThan(0);
    expect(steps).toBe(spokes);
  });

  test('keeps rotating under reduced motion, without the strobe', () => {
    // A spinner that stops entirely stops reporting that work is happening.
    // The repo's convention is to keep the rotation and drop the modulation.
    // The override is the LAST .animate-spinner-spokes rule — the base rule
    // appears earlier in the file, outside any media query.
    const overrideAt = css.lastIndexOf('.animate-spinner-spokes');
    const rule = css.slice(overrideAt, css.indexOf('}', overrideAt) + 1);

    expect(rule).toContain('linear');
    expect(rule).not.toContain('steps(');

    // ...and it really is inside the reduced-motion block, not just later on.
    const enclosingMedia = css.lastIndexOf('@media', overrideAt);
    expect(css.slice(enclosingMedia, enclosingMedia + 60)).toContain('prefers-reduced-motion');
  });

  test('defaults to orbit so existing call sites are untouched', () => {
    expect(source).toContain("variant = 'orbit'");
  });
});

describe('Loading ring variant', () => {
  test('the ring is drawn on the shared status geometry, not its own circle', () => {
    // The whole point of the variant: a todo that starts running must not swap
    // to a fatter, larger disc than the `pending` glyph it replaces.
    expect(source).toContain("import { STATUS_RING } from './status-ring'");
    // Slice from AFTER the ring guard to the next variant guard — searching
    // from 0 would find the ring guard itself and yield an empty body, i.e. an
    // assertion that can never pass.
    const ringBlock = source.slice(source.indexOf("if (variant === 'ring')"));
    const body = ringBlock.slice(0, ringBlock.indexOf('if (variant ===', 1));
    expect(body.length).toBeGreaterThan(200);
    expect(body).toContain('r={STATUS_RING.RADIUS}');
    expect(body).toContain('strokeWidth={STATUS_RING.STROKE}');
    // No literal geometry smuggled in beside the shared constants.
    expect(body).not.toMatch(/r="\d/);
    expect(body).not.toMatch(/strokeWidth="\d/);
  });
});

describe('Loading ring motion', () => {
  test('only turns: nothing in the ring animates a value that repaints', () => {
    // A changing dash runs on the main thread, so the arc froze while the page loaded.
    for (const variant of ['orbit', 'ring'] as const) {
      const html = renderToStaticMarkup(<Loading variant={variant} />);
      expect(html.match(/animate-[\w-]+/g)).toEqual(['animate-spinner-orbit']);
      expect(html).toContain('stroke-dasharray="30 70"');
    }
    expect(css).toMatch(/@keyframes spinner-orbit \{\s*to \{\s*transform: rotate\(360deg\);\s*\}\s*\}/);
    expect(css).toMatch(/\.animate-spinner-orbit \{[^}]*spinner-orbit [\d.]+s linear infinite/);
  });
});
