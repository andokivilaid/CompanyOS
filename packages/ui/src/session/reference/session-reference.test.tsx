import { expect, test } from 'bun:test';
import type { ToolCallBlock } from '@kortix/sdk';

import { logOutput } from './session-made';

test('the output of a session: each shown file once, pictures apart, nothing from a failed call', () => {
  const show = (id: string, path: string, status = 'complete') => ({ type: 'tool_call', id, call_id: id, name: 'show', status, input: { type: 'file', path } }) as unknown as ToolCallBlock;
  expect(logOutput([show('1', '/workspace/a.png'), show('2', '/workspace/a.png'), show('3', '/workspace/plan.pdf'), show('4', '/workspace/x.png', 'error')])).toEqual({ images: ['/workspace/a.png'], files: ['/workspace/plan.pdf'], sources: 0 });
  expect(logOutput([])).toEqual({ images: [], files: [], sources: 0 });
});
