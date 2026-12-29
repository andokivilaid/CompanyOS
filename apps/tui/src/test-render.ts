import { CodeRenderable, type Renderable } from '@opentui/core';
import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

function pendingHighlights(node: Renderable): Promise<void>[] {
  if (node instanceof CodeRenderable && node.isHighlighting) return [node.highlightingDone];
  return node.getChildren().flatMap(pendingHighlights);
}

/** React can commit a blank markdown frame before OpenTUI's async highlighter finishes. */
export async function renderWithHighlights(...args: Parameters<typeof testRender>) {
  const setup = await testRender(...args);
  async function flush() {
    await act(async () => {});
    for (;;) {
      await setup.flush();
      const pending = pendingHighlights(setup.renderer.root);
      if (!pending.length) return;
      await Promise.all(pending);
    }
  }
  return { ...setup, flush };
}
