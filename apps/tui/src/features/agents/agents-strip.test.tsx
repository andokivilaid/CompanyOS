import { describe, expect, test } from 'bun:test';

import { testRender } from '@opentui/react/test-utils';

import type { AgentRow } from './agents-model.ts';
import { AgentsStripView, STRIP_MAX_ROWS, stripHeight, stripRows } from './agents-strip.tsx';

const NOW = Date.parse('2026-12-06T12:00:00Z');

function row(handle: string, state: AgentRow['state'], extra: Partial<AgentRow> = {}): AgentRow {
  return {
    sessionId: `s-${handle}`,
    handle,
    agent: handle,
    state,
    attention: null,
    line: null,
    activityMs: NOW - 5 * 60_000,
    workingSinceMs: state === 'working' ? NOW - 2 * 60_000 : null,
    teammate: false,
    ...extra,
  } as AgentRow;
}

describe('agents strip', () => {
  test('lists what needs you first, then working, then done', () => {
    const rows = stripRows({
      needs_you: [row('planner', 'needs_input', { attention: 'question' })],
      working: [row('reviewer', 'working')],
      done: [row('poet', 'completed')],
    });
    expect(rows.map((entry) => entry.handle)).toEqual(['planner', 'reviewer', 'poet']);
  });

  test('its height counts the rows, the +N more line and the key hint', () => {
    expect(stripHeight(0)).toBe(0);
    expect(stripHeight(2)).toBe(3);
    expect(stripHeight(STRIP_MAX_ROWS + 3)).toBe(STRIP_MAX_ROWS + 2);
  });

  test('draws each agent with its state in minutes, and the selected row\'s keys', async () => {
    const rows = [row('planner', 'needs_input', { attention: 'question' }), row('reviewer', 'working'), row('poet', 'completed')];
    const setup = await testRender(<AgentsStripView rows={rows} selected={1} width={70} now={NOW} />, { width: 72, height: 6 });
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('planner');
    expect(frame).toContain('Has a question');
    expect(frame).toContain('working · 2m');
    expect(frame).toContain('done · 5m');
    expect(frame).toContain('Enter peek · o open · x stop · Esc back');
    setup.renderer.destroy();
  });
});
