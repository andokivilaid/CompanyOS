/**
 * The open session's subagents as a list under the prompt input, what waits
 * on the person first:
 *
 *   ? planner    Has a question
 *   ● reviewer   working · 2m         Checks the diff against the spec
 *   ✓ poet       done · 5m
 *
 * `↓` on an empty prompt selects the first row. `↑`/`↓` move, Enter peeks,
 * `o` opens the session, `x` stops a working one, Esc (or `↑` on the first
 * row) returns to the prompt. `/agents` still lists workflow runs and held
 * messages; this list is the subagents only.
 *
 * The age ticks every 15 s, in this component alone: a working agent never
 * re-renders the transcript.
 */

import { useKeyboard } from '@opentui/react';
import { useEffect, useMemo, useState } from 'react';

import { printable } from '../../lib/printable.ts';
import { relativeAge } from '../../lib/relative-time.ts';
import { theme } from '../../theme.ts';
import { layoutRow } from '../../ui/index.ts';
import { type PeekTarget, useAgentNav } from './agent-nav.tsx';
import { AGENT_GROUP_ORDER, type AgentGroups, type AgentRow, isActive } from './agents-model.ts';
import { useSessionAgents } from './use-session-agents.ts';

/** Rows the list shows; the rest are one `+N more · /agents` line. */
export const STRIP_MAX_ROWS = 5;

const GLYPH: Record<AgentRow['state'], { glyph: string; color: string }> = {
  needs_input: { glyph: '?', color: theme.accent },
  working: { glyph: '●', color: theme.busy },
  idle: { glyph: '✓', color: theme.ok },
  completed: { glyph: '✓', color: theme.ok },
  failed: { glyph: '!', color: theme.danger },
  stopped: { glyph: '○', color: theme.faint },
};

/** Rows the list draws for `count` subagents: the rows, `+N more`, the key hint. */
export function stripHeight(count: number): number {
  if (count === 0) return 0;
  return Math.min(count, STRIP_MAX_ROWS) + (count > STRIP_MAX_ROWS ? 1 : 0) + 1;
}

/** Every subagent row in list order: needs you, working, done. */
export function stripRows(groups: AgentGroups): AgentRow[] {
  return AGENT_GROUP_ORDER.flatMap((id) => groups[id]);
}

/** `working · 2m`, `Has a question`, `done · 5m`: minutes, never seconds. */
export function stripState(row: AgentRow, now: number): string {
  switch (row.state) {
    case 'needs_input':
      return row.attention === 'question'
        ? 'Has a question'
        : row.attention === 'approval'
          ? 'Waits for your approval'
          : 'Needs you';
    case 'working':
      if (row.workingSinceMs === null) return 'working';
      return relativeAge(row.workingSinceMs, now) === 'now' ? 'working' : `working · ${relativeAge(row.workingSinceMs, now)}`;
    case 'failed':
      return "Didn't finish";
    case 'stopped':
      return 'Stopped';
    default:
      return row.activityMs > 0 ? `done · ${relativeAge(row.activityMs, now)}` : 'done';
  }
}

export interface AgentsStripViewProps {
  rows: readonly AgentRow[];
  /** The selected row, or null while the prompt has the keyboard. */
  selected: number | null;
  width: number;
  now: number;
}

export function AgentsStripView({ rows, selected, width, now }: AgentsStripViewProps) {
  if (rows.length === 0) return null;
  const shown = rows.slice(0, STRIP_MAX_ROWS);
  const more = rows.length - shown.length;
  const nameWidth = Math.min(Math.max(...shown.map((row) => printable(row.handle).length), 6), 24);
  const inner = Math.max(width - 4, 10);
  const current = selected !== null ? rows[selected] : undefined;
  return (
    <box flexDirection="column" width={width} paddingLeft={1}>
      {shown.map((row, index) => {
        const isCursor = index === selected;
        const mark = GLYPH[row.state];
        const left = `${printable(row.handle).slice(0, nameWidth).padEnd(nameWidth)}  ${stripState(row, now)}`;
        return (
          <text
            key={row.sessionId}
            fg={isCursor ? theme.fg : theme.dim}
            bg={isCursor ? theme.surface : undefined}
            wrapMode="none"
          >
            <span fg={mark.color}>{`${mark.glyph} `}</span>
            {layoutRow(left, row.line ? printable(row.line) : '', inner)}
          </text>
        );
      })}
      {more > 0 ? <text fg={theme.faint}>{`  +${more} more · /agents`}</text> : null}
      <text fg={theme.faint} wrapMode="none">
        {current
          ? `  Enter peek · o open${isActive(current.state) ? ' · x stop' : ''} · Esc back`
          : '  ↓ select an agent'}
      </text>
    </box>
  );
}

function useStripNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export interface AgentsStripProps {
  projectId: string;
  sessionId: string;
  width: number;
  /** The selected row, or null while the prompt has the keyboard. */
  selected: number | null;
  onSelect(index: number | null): void;
  /** The rows changed: the composer reads the count for `↓`. */
  onRows?(count: number): void;
}

/** The list with its data and keys. Keys act only while a row is selected. */
export function AgentsStrip({ projectId, sessionId, width, selected, onSelect, onRows }: AgentsStripProps) {
  const agents = useSessionAgents(projectId, sessionId);
  const nav = useAgentNav();
  const rows = useMemo(() => stripRows(agents.groups), [agents.groups]);
  const now = useStripNow(rows.some((row) => row.state === 'working'));

  useEffect(() => onRows?.(rows.length), [rows.length, onRows]);
  // A row that went away takes the selection back to the prompt, never to a stranger.
  useEffect(() => {
    if (selected !== null && selected >= Math.min(rows.length, STRIP_MAX_ROWS)) onSelect(null);
  }, [rows.length, selected, onSelect]);

  useKeyboard((key) => {
    if (selected === null) return;
    const row = rows[selected];
    const last = Math.min(rows.length, STRIP_MAX_ROWS) - 1;
    const target: PeekTarget | null = row ? { sessionId: row.sessionId, title: row.handle } : null;
    if (key.name === 'escape') {
      key.preventDefault();
      onSelect(null);
    } else if (key.name === 'up') {
      key.preventDefault();
      onSelect(selected > 0 ? selected - 1 : null);
    } else if (key.name === 'down') {
      key.preventDefault();
      onSelect(Math.min(selected + 1, last));
    } else if (key.name === 'return' && target) {
      key.preventDefault();
      onSelect(null);
      nav.peek(target);
    } else if (key.name === 'o' && !key.ctrl && !key.meta && target) {
      key.preventDefault();
      onSelect(null);
      nav.switchTo(target.sessionId);
    } else if (key.name === 'x' && !key.ctrl && !key.meta && row && isActive(row.state)) {
      key.preventDefault();
      agents.stop({ sessionId: row.sessionId, title: row.handle });
    }
  });

  return <AgentsStripView rows={rows} selected={selected} width={width} now={now} />;
}
