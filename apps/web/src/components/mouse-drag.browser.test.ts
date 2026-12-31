import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { turnViewportClassName } from '../../../../packages/ui/src/session/turn/turn-viewport';

// A mouse drag over text in real Chromium, with the stylesheet @kortix/ui ships, the class of a
// contained chat turn and the page's drag mark. Without the mark or its rule Chromium ends the
// page (`providers/mouse-drag.ts`).
const ui = import.meta.dir + '/../../../../packages/ui';
const css = readFileSync(ui + '/dist/styles.css', 'utf8');
const turn = turnViewportClassName('measured', 'mt-12', 120, true);

let browser: Browser;
let script: string;

beforeAll(async () => {
  const build = await Bun.build({ entrypoints: [ui + '/src/providers/mouse-drag.ts'], target: 'browser', format: 'esm' });
  script = await build.outputs[0].text();
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_BROWSERS_PATH ? undefined : (Bun.which('chromium') ?? undefined),
    args: ['--no-sandbox'],
    timeout: 20_000,
  });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

async function openTranscript(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const turns = `<div class="${turn}" data-turn><p>${'text to select '.repeat(20)}</p></div>`.repeat(40);
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${turns}</body></html>`);
  await page.addScriptTag({ type: 'module', content: `${script}\nmarkMouseDrag();` });
  return page;
}

const visibility = (page: Page) => page.locator('[data-turn]').first().evaluate((el) => getComputedStyle(el).contentVisibility);

test('a turn is skippable before a drag, laid out during it, and skippable again after it', async () => {
  const page = await openTranscript();
  await page.mouse.move(200, 200);
  expect(await visibility(page)).toBe('auto');
  await page.mouse.down();
  await page.mouse.move(240, 220);
  expect(await visibility(page)).toBe('visible');
  await page.mouse.up();
  await page.mouse.move(250, 230);
  expect(await visibility(page)).toBe('auto');
  await page.close();
}, 30_000);

test('the page survives turns that become skippable under a text selection', async () => {
  const page = await openTranscript();
  let crashed = false;
  page.on('crash', () => {
    crashed = true;
  });
  // Every move makes the other half of the turns skippable.
  await page.evaluate((contained) => {
    let move = 0;
    addEventListener('mousemove', () => {
      move += 1;
      document.querySelectorAll('[data-turn]').forEach((el, i) => {
        el.className = (i + move) % 2 ? contained : '';
      });
    });
  }, turn);
  await page.mouse.move(100, 100);
  await page.mouse.down();
  for (let i = 0; i < 60 && !crashed; i++) {
    await page.mouse.move(100 + ((i * 37) % 600), 60 + ((i * 53) % 480)).catch(() => {});
  }
  expect(crashed).toBe(false);
  expect(await page.title()).toBe(''); // the page still answers
  await page.close();
}, 30_000);
