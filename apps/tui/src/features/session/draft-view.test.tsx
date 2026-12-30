import { afterEach, describe, expect, jest, test } from 'bun:test';
import { act } from 'react';

import type { TestRendererSetup } from '@opentui/core/testing';
import { testRender } from '@opentui/react/test-utils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';

import type { ResolvedHost } from '../../auth/hosts.ts';
import { initKortix, resetKortixForTest } from '../../kortix.ts';
import { DraftView } from './draft-view.tsx';
import { type DraftPicks, NO_DRAFT_PICKS } from './pickers/use-draft-selection.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: TestRendererSetup | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  active?.renderer.destroy();
  jest.useRealTimers();
  active = null;
  server?.stop(true);
  server = null;
  resetKortixForTest();
});

const BRAILLE = /[⠁-⣿]/;
const SYMBOL_TOP = '████      ████      ████';
const wait = (ms: number) =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));

/** The draft with its picks held as the app holds them. */
function Draft({ projectId, onPicks }: { projectId: string | null; onPicks?: (picks: DraftPicks) => void }) {
  const [picks, setPicks] = useState<DraftPicks>(NO_DRAFT_PICKS);
  return (
    <DraftView
      projectId={projectId}
      picks={picks}
      onPicks={(update) =>
        setPicks((current) => {
          const next = update(current);
          onPicks?.(next);
          return next;
        })
      }
      width={120}
      height={34}
      focused
      borderless
      context={{ hasProject: true, hasSession: false, hasAccount: true, capabilities: null }}
      splashLines={[{ label: '', value: 'TUI e2e · My workspace' }]}
      trayLeft="localhost · TUI e2e"
      onStart={async () => {}}
      onCommand={() => {}}
      onToast={() => {}}
    />
  );
}

async function mount(projectId: string | null = null, onPicks?: (picks: DraftPicks) => void): Promise<TestRendererSetup> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const setup = await testRender(
    <QueryClientProvider client={client}>
      <Draft projectId={projectId} onPicks={onPicks} />
    </QueryClientProvider>,
    { width: 120, height: 34, useMouse: true },
  );
  active = setup;
  await setup.renderOnce();
  return setup;
}

/** Where the symbol's top row is on screen. */
function symbolCell(frame: string): { x: number; y: number } {
  const rows = frame.split('\n');
  const y = rows.findIndex((row) => row.includes(SYMBOL_TOP));
  return { x: (rows[y] ?? '').indexOf('█') + 2, y };
}

// mockMouse.click sleeps between down and up, which would stall on the paused clock.
async function clickAndAdvance(setup: TestRendererSetup, x: number, y: number, ms: number) {
  await act(async () => {
    await setup.mockMouse.pressDown(x, y);
    await setup.mockMouse.release(x, y);
  });
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await setup.renderOnce();
}

describe('the empty draft: a click on the symbol plays Game of Life', () => {
  test('a click starts it, a second click sends it back to the symbol', async () => {
    const setup = await mount();
    const resting = setup.captureCharFrame();
    const { x, y } = symbolCell(resting);
    expect(y).toBeGreaterThan(0);

    jest.useFakeTimers();
    await clickAndAdvance(setup, x, y, 1100);
    const living = setup.captureCharFrame();
    expect(living).toMatch(BRAILLE);
    expect(living).toContain('Type a prompt to start.');

    await clickAndAdvance(setup, x, y, 2500);
    // Home again: the very frame it started from, symbol on the same rows.
    expect(setup.captureCharFrame()).toBe(resting);
  });

  test('a click on the input does not start it', async () => {
    const setup = await mount();
    const rows = setup.captureCharFrame().split('\n');
    const inputRow = rows.findIndex((row) => row.includes('What should Kortix do?'));
    jest.useFakeTimers();
    await clickAndAdvance(setup, 10, inputRow, 1100);
    expect(setup.captureCharFrame()).not.toMatch(BRAILLE);
  });
});

describe('the draft picks what the first prompt starts with', () => {
  test('/agent opens the workspace agents without a session, and the pick shows in the tray', async () => {
    server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname.endsWith('/workspaces/p1/detail')
          ? Response.json({
              project_id: 'p1',
              config: { agents: [{ name: 'engineering' }, { name: 'mykortix' }], default_agent: 'engineering' },
            })
          : Response.json({ message: 'not here' }, { status: 404 }),
    });
    const host: ResolvedHost = {
      name: 'test',
      backendUrl: `http://localhost:${server.port}/v1`,
      token: 'test-token',
      accountId: '',
      userEmail: '',
      source: 'env',
    };
    initKortix(host);
    const picked: DraftPicks[] = [];
    const setup = await mount('p1', (picks) => picked.push(picks));
    await wait(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('engineering · new session');

    await act(async () => {
      await setup.mockInput.typeText('/agent', 1);
    });
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();
    const open = setup.captureCharFrame();
    expect(open).not.toContain('needs an open session');
    expect(open).toContain('mykortix');

    await act(async () => setup.mockInput.pressArrow('down'));
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();
    expect(picked.at(-1)?.agent).toBe('mykortix');
    expect(setup.captureCharFrame()).toContain('mykortix · new session');
  });
});
