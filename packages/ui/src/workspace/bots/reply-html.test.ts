import { expect, test } from 'bun:test';

import { replyHtml } from './reply-html';

test('a copied reply keeps its lists, bold words and outside links', () => {
  const html = replyHtml('**Done.**\n\n- [Plan](https://example.test/plan): ready');
  expect(html).toContain('<strong>Done.</strong>');
  expect(html).toContain('<li><a href="https://example.test/plan">Plan</a>: ready</li>');
});

test('HTML in a reply is copied as words, and a link that runs a script is not a link', () => {
  const html = replyHtml('<img src=x onerror=alert(1)>\n\n[open](javascript:alert(1)) [q](https://example.test/"onclick="x)');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('javascript:');
  expect(html).not.toContain('"onclick=');
});
