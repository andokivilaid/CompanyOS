import { expect, mock, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

mock.module('@/lib/utils/theme', () => ({
  THEME: { light: {}, dark: {} },
  withAlpha: () => '',
}));
const { generateHighlightedCodeHtml } = await import('./file-preview-html');

test('the code shows without a network, and gets its colors when they arrive', () => {
  const html = generateHighlightedCodeHtml('a: <b>\nend\n', 'yaml', true);
  // Nothing in the page itself waits for another server.
  expect(html).not.toMatch(/<(?:script|link)[^>]+(?:src|href)=/);

  const gutter = { innerHTML: '' };
  const area = { innerHTML: '' };
  const added: Array<{ src?: string; onload?: () => void }> = [];
  let load = () => {};
  const context: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => (id === 'gutter' ? gutter : area),
      createElement: () => ({}),
      head: { appendChild: (node: { src?: string }) => added.push(node) },
    },
    window: { addEventListener: (_: string, listener: () => void) => (load = listener) },
  };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], context);
  expect(area.innerHTML).toBe('<span class="code-line">a: &lt;b&gt;</span><span class="code-line">end</span>');
  expect(gutter.innerHTML.match(/gutter-line/g)).toHaveLength(2);

  load();
  context.hljs = { highlight: () => ({ value: '<i>a</i>' }) };
  added.find((node) => node.src)!.onload!();
  expect(area.innerHTML).toBe('<span class="code-line"><i>a</i></span>');
});
