'use client';

/**
 * /debug/tool-chain
 *
 * One run of steps as the chat draws it, with the real tool renderers: a thought, a described
 * command, a script, a file read, a web search with results, an edit, and a reply with app links.
 * `?replay=1` streams the same steps in one at a time, to watch a running run grow and settle.
 * Synthetic data only. Not linked from anywhere.
 */

import '@kortix/ui/session/tool/tools/register';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { ActivityBurst, ToolActivateContext, UnifiedMarkdown } from '@kortix/ui/session';
import { sessionLogOfV1Rows, type ReasoningBlock, type SessionLogBlock, type ToolCallBlock } from '@kortix/sdk';

const at = (ms: number) => new Date(1_000_000 + ms).toISOString();

function tool(id: string, name: string, input: Record<string, unknown>, output = ''): ToolCallBlock {
  return {
    type: 'tool_call',
    id,
    call_id: `call_${id}`,
    name,
    kind: 'other',
    input,
    status: 'complete',
    result: { content: [{ type: 'text', text: output }], is_error: false },
    started_at: at(0),
    ended_at: at(1400),
  };
}

/** A call with display metadata (a script's nested calls), which only the v1 part carries. */
function v1Tool(id: string, name: string, input: Record<string, unknown>, output: string, metadata: Record<string, unknown>): ToolCallBlock {
  const part = { id, messageID: 'msg_dbg', sessionID: 'ses_dbg', type: 'tool', tool: name, callID: `call_${id}`, state: { status: 'completed', input, output, metadata, time: { start: 1_000_000, end: 1_001_400 } } };
  const row = { info: { id: 'msg_dbg', sessionID: 'ses_dbg', role: 'assistant', time: { created: 1 } }, parts: [part] };
  return sessionLogOfV1Rows('dbg', 'ses_dbg', [row as never]).threads[0]!.messages[0]!.blocks[0] as ToolCallBlock;
}

const thought = (id: string, text: string): ReasoningBlock => ({ type: 'reasoning', id, text });

const SEARCH_OUTPUT = JSON.stringify({
  results: [
    {
      query: 'postgres advisory lock leader election',
      results: [
        { title: 'Explicit Locking', url: 'https://www.postgresql.org/docs/current/explicit-locking.html' },
        { title: 'Advisory Lock Functions', url: 'https://www.postgresql.org/docs/current/functions-admin.html' },
        { title: 'Leader election in distributed systems', url: 'https://en.wikipedia.org/wiki/Leader_election' },
        { title: 'Explicit Locking', url: 'https://www.postgresql.org/docs/current/explicit-locking.html' },
        { title: 'pg_try_advisory_lock', url: 'https://pgpedia.info/p/pg_try_advisory_lock.html' },
      ],
    },
  ],
});

const STEPS: SessionLogBlock[] = [
  thought('r1', 'The queue claims jobs twice under load. Check the claim path and the lock docs first.'),
  tool('t1', 'read', { filePath: '/workspace/src/server/jobs/queue/claim.ts' }, 'export async function claim() {}'),
  tool('t2', 'web_search', { query: 'postgres advisory lock leader election' }, SEARCH_OUTPUT),
  tool(
    't3',
    'bash',
    { command: 'bun test src/server/jobs/queue --timeout 20000', description: 'Run the queue tests against the local database' },
    '12 pass\n0 fail',
  ),
  v1Tool('t4', 'codemode', { code: 'const a = await bash({ command: "git status --short" });\nconst b = await read({ path: "package.json" });' }, 'Script completed\nOutput:\nok', {
    calls: [
      { id: 'c1', name: 'bash', args: { command: 'git status --short' }, status: 'completed' },
      { id: 'c2', name: 'read', args: { path: 'package.json' }, status: 'completed' },
    ],
  }),
  thought('r2', 'The claim reads before it locks. Take the advisory lock first.'),
  tool('t5', 'edit', { filePath: '/workspace/src/server/jobs/queue/claim.ts', oldString: 'read()', newString: 'lock(); read()' }, 'Edited'),
];

const REPLY = [
  'Opened [https://github.com/example-org/example-repo/pull/128](https://github.com/example-org/example-repo/pull/128) with the fix, tracked in [https://linear.app/example/issue/ENG-42](https://linear.app/example/issue/ENG-42).',
  '',
  'The claim now takes the lock before it reads the row. See [the locking docs](https://www.postgresql.org/docs/current/explicit-locking.html).',
].join('\n');

export default function DebugToolChainPage() {
  return (
    <Suspense>
      <ToolChain />
    </Suspense>
  );
}

function ToolChain() {
  const client = useMemo(() => new QueryClient({ defaultOptions: { queries: { enabled: false } } }), []);
  const replay = useSearchParams().get('replay') === '1';
  const [count, setCount] = useState(replay ? 1 : STEPS.length);
  useEffect(() => {
    if (!replay || count >= STEPS.length) return;
    const timer = setTimeout(() => setCount((c) => c + 1), 900);
    return () => clearTimeout(timer);
  }, [replay, count]);
  const blocks = useMemo(() => STEPS.slice(0, count), [count]);
  const working = replay && count < STEPS.length;

  return (
    <QueryClientProvider client={client}>
      <ToolActivateContext.Provider value={null}>
        <main className="mx-auto flex max-w-2xl flex-col gap-4 px-6 py-10">
          <ActivityBurst blocks={blocks} sessionId="ses_debug_chain" working={working} isTrailing defaultOpen={!replay} />
          {!working && <UnifiedMarkdown content={REPLY} trust="agent" />}
        </main>
      </ToolActivateContext.Provider>
    </QueryClientProvider>
  );
}
