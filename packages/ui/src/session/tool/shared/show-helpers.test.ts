import { expect, test } from 'bun:test';

// `@kortix/ui/session/tool/shared/show-helpers` is a published entry point
// (package.json exports): a consumer that imports these keeps working although
// the web `show` tool no longer uses them.
test('the published HTML show helpers keep their behaviour', async () => {
  const { buildHtmlStaticUrl, isShowHtmlFile, useShowOpenInTab } = await import('./show-helpers');
  expect(isShowHtmlFile('file', '/workspace/site/index.html')).toBe(true);
  expect(isShowHtmlFile('html', '/workspace/site/page.htm')).toBe(true);
  expect(isShowHtmlFile('image', '/workspace/site/index.html')).toBe(false);
  expect(isShowHtmlFile('file', '/workspace/notes.md')).toBe(false);
  expect(buildHtmlStaticUrl('/workspace/site/page one.html')).toBe('http://localhost:3211/open?path=/workspace/site/page%20one.html');
  expect(typeof useShowOpenInTab).toBe('function');
});
