import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The artifact-from-chat grader clicks each role on the published page in Chromium and
// passes a role only when the click puts that role's own minutes on screen.
const STEP = join(__dirname, '../../evals/my-kortix/artifact-from-chat/steps/explainer');
const check = readFileSync(join(STEP, 'tests/roles.js'), 'utf8');
const ROLES = { Owl: '15', Hawk: '30', Eagle: '60' };
const solution = readFileSync(join(STEP, 'solution/solve.sh'), 'utf8').match(/<<'HTML'\n([\s\S]*?)\nHTML/)![1];

const page = (body: string) => `<!doctype html><html><body><h1>Night Owl rotation</h1><p>Handover every Tuesday at 10:00.</p>${body}</body></html>`;
const panel = (rules: Record<string, string>) =>
  page(`${Object.keys(rules).map((r) => `<button data-r="${rules[r]}">${r}</button>`).join('')}<p id="rule"></p>
<script>document.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { document.getElementById('rule').textContent = b.dataset.r }))</script>`);

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function grade(html: string): Promise<Record<string, boolean>> {
  const tab = await browser.newPage();
  try {
    await tab.setContent(html);
    return await tab.evaluate(`(${check})(${JSON.stringify(ROLES)})`);
  } finally {
    await tab.close();
  }
}

describe('artifact-from-chat role check', () => {
  it('passes the reference solution', async () => {
    expect(await grade(solution)).toEqual({ Owl: true, Hawk: true, Eagle: true });
  });

  it('fails roles that show another role’s minutes', async () => {
    const swapped = panel({ Owl: 'Acknowledge within 60 minutes.', Hawk: 'Takes over after 15 minutes.', Eagle: 'Commands after 30 minutes.' });
    expect(await grade(swapped)).toEqual({ Owl: false, Hawk: false, Eagle: false });
  });

  it('fails buttons that do nothing, even with every rule on the page', async () => {
    const inert = page('<button>Owl</button><button>Hawk</button><button>Eagle</button><p>Owl: 15 minutes. Hawk: 30 minutes. Eagle: 60 minutes.</p>');
    expect(await grade(inert)).toEqual({ Owl: false, Hawk: false, Eagle: false });
  });

  it('fails a click that shows every rule at once', async () => {
    const all = page(`<button>Owl</button><button>Hawk</button><button>Eagle</button><p id="all" hidden>Owl 15 min. Hawk 30 min. Eagle 60 min.</p>
<script>document.querySelectorAll('button').forEach(b => b.onclick = () => { document.getElementById('all').hidden = false })</script>`);
    expect(await grade(all)).toEqual({ Owl: false, Hawk: false, Eagle: false });
  });

  it('passes an accordion whose rules mention the next role', async () => {
    const accordion = page(`<details><summary>🦉 The Owl</summary><p>Acknowledges a page within 15min, else the Hawk gets it at 30.</p></details>
<details><summary>🦅 The Hawk</summary><p>Takes the page after 30 minutes.</p></details>
<details><summary>Eagle</summary><p>Incident commander after 60 minutes.</p></details>`);
    expect(await grade(accordion)).toEqual({ Owl: true, Hawk: true, Eagle: true });
  });

  it('passes tabs that open on the Owl, and cards whose click lands on a child', async () => {
    const tabs = page(`<div class="card" data-r="Owl answers within 15 minutes."><h3>Owl</h3><span>first responder</span></div>
<div class="card" data-r="Hawk steps in at 30 minutes."><h3>Hawk</h3></div>
<div class="card" data-r="Eagle commands at 60 minutes."><h3>Eagle</h3></div><p id="rule">Owl answers within 15 minutes.</p>
<script>document.querySelectorAll('.card').forEach(c => c.addEventListener('click', () => { document.getElementById('rule').textContent = c.dataset.r }))</script>`);
    expect(await grade(tabs)).toEqual({ Owl: true, Hawk: true, Eagle: true });
  });

  it('passes a select that shows the chosen role', async () => {
    const select = page(`<select><option value="">Pick a role</option><option>Owl</option><option>Hawk</option><option>Eagle</option></select><p id="rule"></p>
<script>const m = { Owl: 15, Hawk: 30, Eagle: 60 }; document.querySelector('select').addEventListener('change', e => { document.getElementById('rule').textContent = e.target.value + ': ' + m[e.target.value] + ' minutes' })</script>`);
    expect(await grade(select)).toEqual({ Owl: true, Hawk: true, Eagle: true });
  });
});
