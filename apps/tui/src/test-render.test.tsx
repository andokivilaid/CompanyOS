import { expect, test } from 'bun:test';
import { SyntaxStyle } from '@opentui/core';

import { renderWithHighlights } from './test-render.ts';

test('flush includes a slow highlight even when the first frame is blank', async () => {
  const style = SyntaxStyle.create();
  const setup = await renderWithHighlights(
    <code
      content="delayed text"
      filetype="markdown"
      syntaxStyle={style}
      drawUnstyledText={false}
      onChunks={async (chunks) => {
        await Bun.sleep(650); // Deliberately outlast the old 600 ms settle.
        return chunks;
      }}
    />,
    { width: 40, height: 5 },
  );
  try {
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain('delayed text');
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('delayed text');
  } finally {
    setup.renderer.destroy();
    style.destroy();
  }
});
