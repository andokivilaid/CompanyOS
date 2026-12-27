/**
 * `PeekView` over a fake API: the peeked session's log page arrives after mount,
 * through the real `useSessionView` read (`GET …/log`), as it does in the app.
 * A local `Bun.serve` answers it (`mock.module` would leak into other test files).
 *
 * The scrollbox keeps OpenTUI's `auto` flex basis and still stays off the prompt
 * input: OpenTUI gives a box with a numeric width or height `flexShrink: 0`, so
 * the header (`height={1}`) and the input (`width={width}`) keep their rows and
 * the scrollbox shrinks alone. A sibling that shrinks with it loses a row to
 * rounding: the transcript's working line did, hence its `flexBasis={0}`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sessionLogOfV1Rows } from '@kortix/sdk';
import { testRender } from '@opentui/react/test-utils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';

import { initKortix, resetKortixForTest } from '../../kortix.ts';
import { message, textPart } from '../session/transcript/test-session.ts';
import { PeekView } from './peek-view.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = 'kses_child';

/** The child's log: a question, then an answer of 40 paragraphs, far taller than the view. */
function logPage() {
  const answer = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`).join('\n\n');
  const rows = [
    message('m1', 'user', [textPart('p1', 'count to forty')]),
    message('m2', 'assistant', [textPart('p2', answer)], {
      parentID: 'm1',
      time: { created: Date.now() - 60_000, completed: Date.now() - 30_000 },
    }),
  ];
  const { threads, ...session } = sessionLogOfV1Rows(SESSION, 's1', rows);
  const [root] = threads;
  if (!root) throw new Error('the fixture log has no root thread');
  return {
    session,
    generation: 1,
    threads: threads.map(({ messages: _messages, ...head }) => head),
    thread_id: root.thread_id,
    messages: root.messages,
    has_more: false,
  };
}

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname.endsWith(`/sessions/${SESSION}/log`)
        ? Response.json(logPage())
        : new Response(null, { status: 404 }),
  });
  resetKortixForTest();
  initKortix({
    name: 'test',
    backendUrl: `http://127.0.0.1:${server.port}/v1`,
    token: 'test-token',
    accountId: '',
    userEmail: '',
    source: 'env',
  });
});

afterAll(() => {
  resetKortixForTest();
  server.stop(true);
});

// A roomy view, and the smallest the app opens (`app.tsx` clamps it to 20 x 6).
const SIZES = [
  { width: 60, height: 20 },
  { width: 20, height: 6 },
];

describe('<PeekView/> layout', () => {
  test.each(SIZES)(
    'a thread that loads taller than a $width x $height view leaves the prompt input its three rows',
    async (SIZE) => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const { captureCharFrame, flush, renderer } = await testRender(
        <QueryClientProvider client={queryClient}>
          <PeekView
            projectId="p1"
            target={{ sessionId: SESSION, title: 'Counter' }}
            width={SIZE.width}
            height={SIZE.height}
            onClose={() => {}}
            onOpen={() => {}}
          />
        </QueryClientProvider>,
        SIZE,
      );
      // Settle until the page is read and painted (its markdown paints a frame after the read).
      const deadline = Date.now() + 5_000;
      while (!/line-\d/.test(captureCharFrame()) && Date.now() < deadline) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
        await flush();
      }
      await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
      await flush();
      const rows = captureCharFrame().split('\n');
      // The answer outgrew the view: its first line scrolled off, its end sits above the input.
      expect(rows.some((row) => row.trim() === 'line-1')).toBe(false);
      expect(rows.slice(0, SIZE.height - 3).join('\n')).toMatch(/line-(3\d|40)/);
      // The last three rows are the prompt input, and nothing else: its borders and its line.
      expect(rows[SIZE.height - 3]?.trim()).toMatch(/^╭─+╮$/);
      expect(rows[SIZE.height - 2]).toContain('› Message');
      expect(rows[SIZE.height - 1]?.trim()).toMatch(/^╰─+╯$/);
      act(() => renderer.destroy());
    },
  );
});
