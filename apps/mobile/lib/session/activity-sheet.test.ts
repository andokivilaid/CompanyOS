import { describe, expect, test } from 'bun:test';
import { sessionLogOfV1Rows, sessionLogTurns, toolCallBlock, type ToolCallBlock, type ToolPart } from '@kortix/sdk';
import { blocksOf } from '@/lib/testing/session-log';

import { burstView } from './activity';
import {
  activitySheetEntries,
  burstHasPendingPermission,
  commandLabel,
  detailCopyText,
  ownsBurst,
  runWorkSheetSteps,
  sheetCallIds,
  toolHasDetail,
  workSheetSteps,
} from './activity-sheet';

// ─── Fixtures ────────────────────────────────────────────────────────────────

let seq = 0;

function tool(
  name: string,
  status: 'pending' | 'running' | 'completed' | 'error',
  input: Record<string, unknown> = {},
  state: Record<string, unknown> = {},
): ToolPart {
  seq += 1;
  return {
    type: 'tool',
    id: `prt_${seq}`,
    callID: `call_${seq}`,
    tool: name,
    sessionID: 's',
    messageID: 'm',
    state: { status, input, ...(status === 'error' ? { error: 'boom' } : {}), ...state },
  } as unknown as ToolPart;
}

/** One call as a block. */
function call(...args: Parameters<typeof tool>) {
  return toolCallBlock(tool(...args));
}

function reasoning(text: string, time: { start?: number; end?: number } = { start: 1, end: 2 }): unknown {
  seq += 1;
  return { type: 'reasoning', id: `prt_${seq}`, sessionID: 's', messageID: 'm', text, time };
}

function patch(): unknown {
  seq += 1;
  return { type: 'patch', id: `prt_${seq}`, sessionID: 's', messageID: 'm', hash: 'h', files: ['/w/a.ts'] };
}

function entriesFor(parts: unknown[], working = false, isTrailing = false) {
  return activitySheetEntries(burstView(blocksOf(parts), working, isTrailing));
}

// ─── Thought summary ─────────────────────────────────────────────────────────

describe('toolHasDetail', () => {
  test('a call with arguments, output, an error, or still running has a detail', () => {
    expect(toolHasDetail(call('bash', 'completed', { command: 'ls' }))).toBe(true);
    expect(toolHasDetail(call('bash', 'error'))).toBe(true);
    expect(toolHasDetail(call('bash', 'running'))).toBe(true);
    expect(toolHasDetail(call('custom', 'completed', {}, { output: 'ok' }))).toBe(true);
  });

  test('a finished call with no arguments and no output has none', () => {
    expect(toolHasDetail(call('bash', 'completed'))).toBe(false);
    expect(toolHasDetail(call('custom', 'completed', { a: '' }, { output: '  ' }))).toBe(false);
  });

  test('navigation-only rows have none', () => {
    expect(toolHasDetail(call('project_select', 'completed', { project: 'p' }))).toBe(false);
    expect(toolHasDetail(call('oc-project-create', 'completed', { name: 'p' }))).toBe(false);
    expect(toolHasDetail(call('todoread', 'completed', { x: 1 }))).toBe(false);
  });

  test('a block that is not a tool call has none: a kept patch summary is a bare "Used" entry', () => {
    const [entry] = entriesFor([patch(), tool('bash', 'completed')]);
    expect(entry).toMatchObject({ kind: 'tool', title: 'Used', openable: false, running: false, failed: false });
  });
});

// ─── Ownership ───────────────────────────────────────────────────────────────

describe('ownsBurst', () => {
  test('a burst owns the open sheet when it shares any block', () => {
    expect(ownsBurst(['a', 'b'], [{ id: 'b' }, { id: 'c' }])).toBe(true);
  });

  test('a burst with no shared block does not', () => {
    expect(ownsBurst(['a'], [{ id: 'b' }])).toBe(false);
    expect(ownsBurst([], [{ id: 'b' }])).toBe(false);
  });
});

describe('burstHasPendingPermission', () => {
  test('true when a pending permission names a call the sheet showed', () => {
    expect(burstHasPendingPermission(['call_1', 'call_2'], [{ tool: { callID: 'call_2' } }])).toBe(true);
  });

  test('false for other calls and permissions without a call', () => {
    expect(burstHasPendingPermission(['call_1'], [{ tool: { callID: 'call_9' } }, {}])).toBe(false);
  });
});

// ─── Entries ─────────────────────────────────────────────────────────────────

describe('activitySheetEntries', () => {
  test('thoughts are never entries, whatever their text', () => {
    const entries = entriesFor([reasoning('**Planning**\n\nFirst read the file.'), reasoning('   '), tool('bash', 'completed')]);
    expect(entries).toHaveLength(1);
    expect(entries.every((e) => e.kind === 'tool')).toBe(true);
    expect(entriesFor([reasoning('only thinking')])).toEqual([]);
  });

  test('a same-family group expands into one entry per call', () => {
    const entries = entriesFor([
      tool('read', 'completed', { filePath: '/w/a.ts' }),
      tool('read', 'completed', { filePath: '/w/b.ts' }),
    ]);
    expect(entries.map((e) => e.title)).toEqual(['Read a.ts', 'Read b.ts']);
    expect(entries.every((e) => e.kind === 'tool')).toBe(true);
  });

  test('a batch search reads as a list, not with the separator the tool takes', () => {
    const entries = entriesFor([tool('web_search', 'completed', { query: 'tram fares ||| castle hours' })]);
    expect(entries[0]?.title).toBe('Searched tram fares, castle hours');
  });

  test('tool titles use the SDK step label with its object', () => {
    const entries = entriesFor([
      tool('web_search', 'completed', { query: 'queue messages while working' }),
      tool('webfetch', 'completed', { url: 'https://example.com/docs' }),
    ]);
    expect(entries.map((e) => e.title)).toEqual([
      'Searched queue messages while working',
      'Fetched https://example.com/docs',
    ]);
  });

  test('an unknown tool is named in plain words, never by its identifier', () => {
    const entries = entriesFor([tool('linear/create_issue', 'completed'), tool('bash', 'completed')]);
    expect(entries[0]?.title).toBe('Used Create Issue');
  });

  test('a call without an object is the verb alone', () => {
    const entries = entriesFor([tool('bash', 'completed'), tool('read', 'completed')]);
    expect(entries.map((e) => e.title)).toEqual(['Ran', 'Read']);
  });

  test('a running call in a live burst uses the participle and is running', () => {
    const entries = entriesFor(
      [tool('bash', 'completed', { command: 'ls' }), tool('bash', 'running', { command: 'bun test' })],
      true,
      true,
    );
    expect(entries.map((e) => [e.title, e.running])).toEqual([
      ['Ran ls', false],
      ['Running bun test', true],
    ]);
  });

  test('a pending call in a settled turn is not running', () => {
    const entries = entriesFor([tool('bash', 'completed'), tool('bash', 'pending', { command: 'ls' })]);
    expect(entries[1]).toMatchObject({ title: 'Ran ls', running: false });
  });

  test('a failed call is flagged', () => {
    const entries = entriesFor([tool('bash', 'error', { command: 'ls' }), tool('bash', 'completed')]);
    expect(entries.map((e) => (e.kind === 'tool' ? e.failed : null))).toEqual([true, false]);
  });

  test('a failed call carries its error as one line; a call that succeeded carries none', () => {
    const entries = entriesFor([
      tool('bash', 'error', { command: 'ls' }),
      tool('bash', 'completed', { command: 'cat x' }, { output: 'Error: No such file\nmore detail' }),
      tool('bash', 'completed', { command: 'pwd' }, { output: '/w' }),
    ]);
    expect(entries.map((e) => [e.failed, e.error])).toEqual([
      [true, 'boom'],
      [true, 'Error: No such file'],
      [false, undefined],
    ]);
  });

  test('tool entries carry their block and a stable key', () => {
    const part = tool('grep', 'completed', { pattern: 'queue' });
    const blocks = blocksOf([part, reasoning('x')]);
    const [entry] = activitySheetEntries(burstView(blocks, false, false));
    expect(entry).toMatchObject({ kind: 'tool', key: part.id, openable: true });
    expect(entry?.block).toBe(blocks[0]);
  });

  test('a tool entry without a detail is not openable', () => {
    const entries = entriesFor([tool('bash', 'completed'), tool('read', 'completed', { filePath: '/a.ts' })]);
    expect(entries.map((e) => e.openable)).toEqual([false, true]);
  });

  test('plumbing never becomes an entry', () => {
    const entries = entriesFor([tool('get_mem', 'completed'), tool('bash', 'completed'), tool('read', 'completed')]);
    expect(entries.map((e) => e.title)).toEqual(['Ran', 'Read']);
  });
});

describe('workSheetSteps', () => {
  test('a settled turn\'s work lists bursts, standalone calls and interim text in call order', () => {
    const [read, bash, agent] = blocksOf([
      tool('read', 'completed', { filePath: '/w/a.ts' }),
      tool('bash', 'completed', { command: 'ls' }),
      tool('task', 'completed', { description: 'Check docs' }),
    ]);
    const steps = workSheetSteps([
      { kind: 'burst', blocks: [read!] },
      { kind: 'text', block: { id: 't1', text: '  Now listing the folder.  ' } },
      { kind: 'text', block: { id: 't2', text: '   ' } },
      { kind: 'burst', blocks: [bash!] },
      { kind: 'standalone', block: agent as ToolCallBlock },
    ]);
    const entries = activitySheetEntries({ running: false, steps });
    expect(entries.map((e) => [e.kind, e.title])).toEqual([
      ['tool', 'Read a.ts'],
      ['text', 'Now listing the folder.'],
      ['tool', 'Ran ls'],
      ['tool', entries[3]!.title],
    ]);
    expect(entries[1]).toMatchObject({ openable: false, running: false, failed: false });
    expect(sheetCallIds(steps)).toEqual([
      (read as ToolCallBlock).call_id,
      (bash as ToolCallBlock).call_id,
      (agent as ToolCallBlock).call_id,
    ]);
  });
});

describe('runWorkSheetSteps', () => {
  type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];

  function reportTurn(
    id: string,
    parts: unknown[],
    options: { live?: boolean } = {},
  ) {
    const rows: V1MessageRow[] = [
      {
        info: {
          id,
          sessionID: 's',
          role: 'user',
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: 1000 },
        },
        parts: [{ id: `${id}-u`, sessionID: 's', messageID: id, type: 'text', synthetic: true, text: 'report' }],
      } as V1MessageRow,
      {
        info: {
          id: `${id}-a`,
          sessionID: 's',
          role: 'assistant',
          agent: 'build',
          modelID: 'test',
          providerID: 'test',
          mode: 'build',
          path: { cwd: '/', root: '/' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          parentID: id,
          time: options.live ? { created: 1000 } : { created: 1000, completed: 2000 },
        },
        parts,
      } as V1MessageRow,
    ];
    return sessionLogTurns(sessionLogOfV1Rows('p', 's', rows).threads[0]!, { busy: Boolean(options.live) })[0]!;
  }

  test('hosted run collects host work first, then each settled report turn in chronological order (stripping relays)', () => {
    const [hostAgent, hostRead] = blocksOf([
      tool('agent', 'completed', { description: 'Draft launch post' }),
      tool('read', 'completed', { filePath: '/workspace/brief.md' }),
    ]);
    const r1 = reportTurn('r1', [
      tool('read', 'completed', { filePath: '/workspace/notes-1.md' }),
      tool('send_message', 'completed', { to: 'peer', body: 'relay' }),
      { id: 'r1-interim', sessionID: 's', messageID: 'r1-a', type: 'text', text: 'Checking tests next.' },
      tool('bash', 'completed', { command: 'bun test' }),
      { id: 'r1-final', sessionID: 's', messageID: 'r1-a', type: 'text', text: 'Report 1 answer.' },
    ]);
    const r2 = reportTurn('r2', [
      tool('read', 'completed', { filePath: '/workspace/notes-2.md' }),
      { id: 'r2-final', sessionID: 's', messageID: 'r2-a', type: 'text', text: 'Report 2 answer.' },
    ]);

    const steps = runWorkSheetSteps(
      [
        { kind: 'burst', blocks: [hostRead!] },
        { kind: 'standalone', block: hostAgent as ToolCallBlock },
      ],
      [r1, r2],
    );
    const entries = activitySheetEntries({ running: false, steps });

    expect(entries.map((e) => [e.kind, e.title])).toEqual([
      ['tool', 'Read brief.md'],
      ['tool', entries[1]!.title],
      ['tool', 'Read notes-1.md'],
      ['text', 'Checking tests next.'],
      ['tool', 'Ran bun test'],
      ['tool', 'Read notes-2.md'],
    ]);
    expect(entries[1]?.block?.id).toBe(hostAgent!.id);
    // Relay calls (`send_message`) never appear in the run sheet.
    expect(entries.some((e) => e.title.toLowerCase().includes('message'))).toBe(false);
  });

  test('skips still-live report turns while preserving host work and earlier settled reports', () => {
    const [hostAgent] = blocksOf([tool('agent', 'completed', { description: 'Draft launch post' })]);
    const settled = reportTurn('r1', [
      tool('read', 'completed', { filePath: '/workspace/notes-1.md' }),
      { id: 'r1-final', sessionID: 's', messageID: 'r1-a', type: 'text', text: 'Answer 1.' },
    ]);
    const live = reportTurn(
      'r2',
      [tool('read', 'running', { filePath: '/workspace/notes-2.md' })],
      { live: true },
    );

    const steps = runWorkSheetSteps(
      [{ kind: 'standalone', block: hostAgent as ToolCallBlock }],
      [settled, live],
    );
    const entries = activitySheetEntries({ running: false, steps });
    expect(entries.map((e) => e.title)).toEqual([entries[0]!.title, 'Read notes-1.md']);
    expect(entries[0]?.block?.id).toBe(hostAgent!.id);
  });

  test('non-hosted anchor puts earlier settled reports before the anchor turn work', () => {
    const [anchorRead] = blocksOf([tool('read', 'completed', { filePath: '/workspace/final.md' })]);
    const earlier = reportTurn('r1', [
      tool('read', 'completed', { filePath: '/workspace/first.md' }),
      { id: 'r1-final', sessionID: 's', messageID: 'r1-a', type: 'text', text: 'First answer.' },
    ]);

    const steps = runWorkSheetSteps(
      [{ kind: 'burst', blocks: [anchorRead!] }],
      [earlier],
      false,
    );
    const entries = activitySheetEntries({ running: false, steps });
    expect(entries.map((e) => e.title)).toEqual(['Read first.md', 'Read final.md']);
  });

  test('handles empty or undefined inputs and report turns with no work', () => {
    const textOnly = reportTurn('r0', [
      { id: 'r0-final', sessionID: 's', messageID: 'r0-a', type: 'text', text: 'Only text.' },
    ]);
    expect(runWorkSheetSteps(undefined, undefined)).toEqual([]);
    expect(runWorkSheetSteps([], [textOnly])).toEqual([]);
  });
});

describe('commandLabel', () => {
  test('a piped script is named by its language, with its first comment as the note', () => {
    const script = "python3 - <<'PY'\nimport json\nfrom pathlib import Path\n\n# Add up the weekly prices\nitems = {\n}\nPY";
    expect(commandLabel(script)).toEqual({ object: 'a Python script', note: 'Add up the weekly prices' });
    expect(commandLabel("cd /workspace && python3 - <<'PY'\nitems = {'a': 1}\nPY")).toEqual({ object: 'a Python script' });
    expect(commandLabel('node -e "console.log(1)"')).toEqual({ object: 'a JavaScript script' });
  });

  test('any other command is its first line only', () => {
    expect(commandLabel('bun test a.test.ts\necho done')).toEqual({ object: 'bun test a.test.ts' });
    expect(commandLabel('python3 build.py --all')).toEqual({ object: 'python3 build.py --all' });
    expect(commandLabel("cat > a.txt <<'EOF'\nhello\nEOF")).toEqual({ object: "cat > a.txt <<'EOF'" });
  });

  test('the agent\'s own description names the step; without one the command is put in words', () => {
    const command = "python3 - <<'PY'\n# Add up\ntotal = 1\nPY";
    const [described, plain] = entriesFor([
      tool('bash', 'completed', { command, description: 'Verify grocery totals' }, { output: '1' }),
      tool('bash', 'completed', { command }, { output: '1' }),
    ]);
    expect(described?.note).toBeUndefined();
    expect(described).toMatchObject({ title: 'Verify grocery totals' });
    expect(plain).toMatchObject({ title: 'Ran a Python script', note: 'Add up' });
  });
});

test('Copy in a detail takes the file a read returned, or a command with its output', () => {
  expect(detailCopyText(call('read', 'completed', { path: 'a.md' }, { output: '# A' }))).toBe('# A');
  expect(detailCopyText(call('read', 'completed', { path: 'a.md' }, { output: '<path>a.md</path><content>\n1: x\n</content>' }))).toBe('x');
  expect(detailCopyText(call('bash', 'completed', { command: 'ls' }, { output: 'a.md\n' }))).toBe('ls\n\na.md');
  expect(detailCopyText(call('bash', 'error', { command: 'x' }))).toBe('x\n\nboom');
  expect(detailCopyText(call('web_search', 'completed', { query: 'x' }, { output: '{"results":[]}' }))).toBe('');
  expect(detailCopyText(call('todowrite', 'completed'))).toBe('');
});
