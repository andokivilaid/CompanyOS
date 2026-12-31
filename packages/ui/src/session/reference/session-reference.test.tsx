import { expect, test } from 'bun:test';
import type { ToolCallBlock } from '@kortix/sdk';

import { logOutput, madeItems, postedFiles } from './session-made';

test('the output of a session: each shown file once, pictures apart, nothing from a failed call', () => {
  const show = (id: string, path: string, status = 'complete') => ({ type: 'tool_call', id, call_id: id, name: 'show', status, input: { type: 'file', path } }) as unknown as ToolCallBlock;
  expect(logOutput([show('1', '/workspace/a.png'), show('2', '/workspace/a.png'), show('3', '/workspace/plan.pdf'), show('4', '/workspace/x.png', 'error')])).toEqual({ images: ['/workspace/a.png'], files: ['/workspace/plan.pdf'], sources: 0 });
  expect(logOutput([])).toEqual({ images: [], files: [], sources: 0 });
});

test('a file posted to the chat counts as output, whatever way its path is written', () => {
  const run = (command: string, status = 'complete') => ({ type: 'tool_call', id: 'c', call_id: 'c', name: 'bash', status, input: { command } }) as unknown as ToolCallBlock;
  expect(postedFiles(run('kortix board post "Two heroes" --file /workspace/out/a.png --file="/workspace/out/b two.png"'))).toEqual(['/workspace/out/a.png', '/workspace/out/b two.png']);
  expect(postedFiles(run("kortix chat post 'Done' --file out/plan.pdf"))).toEqual(['/workspace/out/plan.pdf']);
  // Not known, or not posted.
  expect(postedFiles(run('cd out && kortix board post "x" --file a.png'))).toEqual([]);
  expect(postedFiles(run('kortix board post "x" --file "$OUT/a.png"'))).toEqual([]);
  expect(postedFiles(run('other-tool --file /workspace/a.png'))).toEqual([]);
  expect(postedFiles(run('kortix board post "x" --file /workspace/a.png', 'error'))).toEqual([]);
  expect(logOutput([run('kortix board post "x" --file /workspace/a.png --file /workspace/plan.pdf')])).toMatchObject({ images: ['/workspace/a.png'], files: ['/workspace/plan.pdf'] });
});

test('what a session made stands in the order it was made: a revision moves nothing', () => {
  const artifact = (artifact_id: string, created_at: string, updated_at: string) => ({ artifact_id, title: artifact_id, created_at, updated_at }) as Parameters<typeof madeItems>[0][number];
  const items = madeItems([artifact('b', '2030-01-02', '2030-01-02'), artifact('a', '2030-01-01', '2030-01-09')], ['/workspace/plan.pdf']);
  expect(items.map((item) => item.name)).toEqual(['a', 'b', 'plan.pdf']);
});
