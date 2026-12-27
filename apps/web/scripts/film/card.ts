#!/usr/bin/env bun
/**
 * Renders the share cards (`/presentations/card/<slug>`) to the PNGs the story
 * pages name as their Open Graph image.
 *
 *   bun apps/web/scripts/film/card.ts [slug ...] [--url http://localhost:3000]
 *
 * Each card is captured at 2× through headless Chrome and scaled to
 * 1200 × 630 by ffmpeg (lanczos), so its type is drawn once at the size it
 * ships. No slug renders every card. Output: `apps/web/public/<file>`, where
 * `presentations/card/registry.ts` names the file. Chrome (not Chromium), the
 * same as `render.ts`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

import { CARDS, CARD_SIZE } from '../../src/app/[locale]/presentations/card/registry';

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const url = flag('url', 'http://localhost:3000');
const wanted = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
const cards = wanted.length ? CARDS.filter((c) => wanted.includes(c.slug)) : CARDS;
if (wanted.length && cards.length !== wanted.length) {
  throw new Error(
    `unknown card: ${wanted.filter((w) => !CARDS.some((c) => c.slug === w)).join(', ')}`,
  );
}

const SCALE = 2;
const PUBLIC = join(import.meta.dir, '../../public');
const tmp = mkdtempSync(join(tmpdir(), 'card-'));

const browser = await chromium.launch({ channel: 'chrome' });
const context = await browser.newContext({
  viewport: { width: CARD_SIZE.w, height: CARD_SIZE.h },
  deviceScaleFactor: SCALE,
});
try {
  for (const card of cards) {
    const page = await context.newPage();
    await page.goto(`${url}/presentations/card/${card.slug}`, { timeout: 180_000 });
    await page.waitForFunction(() => !!window.__card, null, { timeout: 180_000 });
    // `next dev` draws its indicator and the annotation toolbar over the page.
    await page.addStyleTag({
      content: 'nextjs-portal, agentation-toolbar { display: none !important; }',
    });
    await page.evaluate(() => window.__card!.ready());
    const cdp = await context.newCDPSession(page);
    // The clip carries the device scale; captureBeyondViewport paints the whole
    // clip (render.ts: a busy machine left a band unpainted without it).
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: CARD_SIZE.w, height: CARD_SIZE.h, scale: SCALE },
      captureBeyondViewport: true,
    });
    const raw = join(tmp, `${card.slug}.png`);
    writeFileSync(raw, Buffer.from(data, 'base64'));
    const out = join(PUBLIC, card.file);
    const r = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-i',
        raw,
        '-vf',
        `scale=${CARD_SIZE.w}:${CARD_SIZE.h}:flags=lanczos`,
        out,
      ],
      { stdio: 'inherit' },
    );
    if (r.status !== 0) throw new Error(`ffmpeg exited ${r.status} on ${card.slug}`);
    console.log(`card → ${out}`);
    await page.close();
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
