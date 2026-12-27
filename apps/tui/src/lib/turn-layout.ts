/**
 * Pure transcript layout rules. No React, no renderer, no SDK client — only
 * the session-log records and the `ClassifiedPart` shapes
 * `classifySessionLogMessage` returns for them, so every rule here is a unit
 * test instead of a screenshot.
 *
 * Three jobs:
 *  1. Decide which classified parts render at all, and collapse a run of
 *     consecutive tool parts into one "Completed N steps" row (the web
 *     transcript's activity burst, reduced to what a terminal row can carry).
 *  2. Turn an SDK `DiffLine[]` into the single unified-diff string OpenTUI's
 *     `<diff>` renderable parses.
 *  3. The small text rules a terminal needs: head N lines, truncate to N
 *     columns, relative time.
 *
 * `formatElapsed` is NOT redeclared here — `lib/transcript-view.ts` owns it.
 * `clip` lives in `lib/text.ts` and is re-exported here for the transcript
 * cards; the relative-time ladders live in `lib/relative-time.ts`.
 */

import {
  type ClassifiedPart,
  type ClassifiedToolPart,
  type DiffLine,
  type SessionLogMessage,
  type SessionLogTurn,
  type ToolView,
  normalizeActivityToolName,
  parseKortixToolResult,
  toolKind,
} from '@kortix/sdk';

/** `show` and `show_user`, named as the SDK's `groupShowSegments` names them. */
export function isShowTool(name: string): boolean {
  const bare = normalizeActivityToolName(name);
  return bare === 'show' || bare === 'show_user';
}

// ============================================================================
// Rows
// ============================================================================

/** A run shorter than this renders as individual cards. "Completed 1 step" is
 *  a door in front of a door: the reader opens a row to find one row. */
export const MIN_COLLAPSE_RUN = 2;

export type TurnRow =
  | { kind: 'part'; key: string; part: ClassifiedPart }
  | { kind: 'steps'; key: string; tools: ClassifiedToolPart[] };

/**
 * Does this part put anything on screen?
 *
 * `step`/`snapshot`/`agent` are bookkeeping markers with no chat-visible
 * content (the same no-op `examples/04-render-transcript.ts` and the web
 * renderers make). Filtering them BEFORE collapsing matters: a `step-start`
 * marker between two tool calls must not break the run in half.
 *
 * A synthetic text part is wire-internal (shell mode's synthetic prompt), and
 * an empty text/reasoning part is nothing at all.
 */
export function isRenderablePart(part: ClassifiedPart): boolean {
  switch (part.kind) {
    case 'step':
    case 'snapshot':
    case 'agent':
      return false;
    case 'text':
      return !part.synthetic && part.text.trim().length > 0;
    case 'reasoning':
      return part.text.trim().length > 0;
    default:
      return true;
  }
}

/** A stable key for a row. Part ids are wire ids; a steps run is keyed by its
 *  first tool so the key survives the run growing at the end while it streams. */
export function rowKey(part: ClassifiedPart): string {
  return 'id' in part ? part.id : 'unknown';
}

/**
 * Drop the invisible parts, then fold every run of `MIN_COLLAPSE_RUN`+
 * consecutive tool parts into one `steps` row.
 */
export function collapseToolRuns(parts: readonly ClassifiedPart[]): TurnRow[] {
  const visible = parts.filter(isRenderablePart);
  const rows: TurnRow[] = [];
  let run: ClassifiedToolPart[] = [];

  const flush = (): void => {
    if (run.length === 0) return;
    if (run.length >= MIN_COLLAPSE_RUN) {
      rows.push({ kind: 'steps', key: `steps:${run[0]?.id}`, tools: run });
    } else {
      for (const tool of run) rows.push({ kind: 'part', key: rowKey(tool), part: tool });
    }
    run = [];
  };

  for (const part of visible) {
    // A `show` is the agent handing something over: its own card, never folded
    // into "Completed N steps" (the web keeps it standalone too).
    if (part.kind === 'tool' && !isShowTool(part.tool.name)) {
      run.push(part);
      continue;
    }
    flush();
    rows.push({ kind: 'part', key: rowKey(part), part });
  }
  flush();
  return rows;
}

/** `keys` with `key` flipped: the expanded set after the reader toggles a row. */
export function toggleKey(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(keys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/**
 * A shell call draws as one closed row the reader opens, not as its command and
 * output. A shell call that answers with a Kortix card (`kortix … --json`) draws
 * that card instead, so it is no row. `ToolCard` and `toggleableKeys` both ask
 * this, so the cursor never lands on a row that does not open.
 */
export function isShellRow(tool: ToolView): boolean {
  if (toolKind(tool.name) !== 'bash') return false;
  return !(
    tool.status === 'done' && parseKortixToolResult(tool.outputText ?? tool.output, tool.name)
  );
}

/**
 * Row keys the reader can expand or collapse, in document order: steps runs,
 * reasoning, and shell calls. The calls of a run are rows only while the run is
 * open in `expanded`; closed, they are not on screen.
 */
export function toggleableKeys(rows: readonly TurnRow[], expanded: ReadonlySet<string>): string[] {
  return rows.flatMap((row) => {
    if (row.kind === 'steps') {
      const calls = expanded.has(row.key) ? row.tools.filter((part) => isShellRow(part.tool)) : [];
      return [row.key, ...calls.map((part) => part.id)];
    }
    if (row.part.kind === 'reasoning') return [row.key];
    return row.part.kind === 'tool' && isShellRow(row.part.tool) ? [row.key] : [];
  });
}

// ============================================================================
// Steps summary
// ============================================================================

export interface StepsSummary {
  /** Tool calls in the run. */
  total: number;
  /** Calls whose normalized status is `error`. */
  failed: number;
  completed: number;
  /** True while any call is still pending or running. */
  running: boolean;
  /** 1-based position of the call that is running now, or 0. */
  runningStep: number;
  /** Title of the call that is running now, or ''. */
  runningTitle: string;
}

export function summarizeSteps(tools: readonly ClassifiedToolPart[]): StepsSummary {
  let failed = 0;
  let running = false;
  let runningStep = 0;
  let runningTitle = '';
  tools.forEach((part, index) => {
    const { status, title, name } = part.tool;
    if (status === 'error') failed += 1;
    if (status === 'running' || status === 'pending') {
      running = true;
      runningStep = index + 1;
      runningTitle = title || name;
    }
  });
  const total = tools.length;
  return { total, failed, completed: total - failed, running, runningStep, runningTitle };
}

function plural(count: number): string {
  return `${count} ${count === 1 ? 'step' : 'steps'}`;
}

/**
 * The one line the collapsed row prints.
 *
 * A running run reports no failure count: its calls are still landing, so any
 * number is a snapshot the next frame contradicts (same rule as the web
 * transcript's `burstSummaryLabel`).
 */
export function stepsLabel(summary: StepsSummary): string {
  const { total, failed, completed, running, runningStep, runningTitle } = summary;
  if (running) {
    const step = runningStep || total;
    return runningTitle ? `Working · step ${step}: ${runningTitle}` : `Working · ${plural(total)}`;
  }
  if (total === 0) return 'Worked';
  if (failed === 0) return `Completed ${plural(total)}`;
  if (completed === 0) return `${plural(total)} failed`;
  return `Completed ${completed} of ${total} steps · ${failed} failed`;
}

// ============================================================================
// Text rules
// ============================================================================

/** The first `max` lines of `text`, and how many were dropped below them. */
export function headLines(text: string, max: number): { lines: string[]; hidden: number } {
  const all = text.replace(/\s+$/, '').split('\n');
  if (max <= 0) return { lines: [], hidden: all.length };
  if (all.length <= max) return { lines: all, hidden: 0 };
  return { lines: all.slice(0, max), hidden: all.length - max };
}

// `clip` moved verbatim to `lib/text.ts`, the relative-time ladders to
// `lib/relative-time.ts`; the transcript cards keep importing `clip` from here.
export { clip } from './text.ts';

// ============================================================================
// Unified diff
// ============================================================================

/**
 * `DiffLine[]` (SDK `toolViewModel`, kind `file-edit`) → one unified-diff
 * string. OpenTUI's `<diff>` takes exactly one `diff` prop and parses it with
 * the `diff` npm package, so the hunk header has to carry real counts — a
 * bare `@@ @@` is not a patch.
 */
export function toUnifiedDiff(path: string, lines: readonly DiffLine[]): string {
  const oldCount = lines.filter((line) => line.type !== 'added').length;
  const newCount = lines.filter((line) => line.type !== 'removed').length;
  const name = path || 'file';
  const body = lines.map((line) => {
    if (line.type === 'added') return `+${line.text}`;
    if (line.type === 'removed') return `-${line.text}`;
    return ` ${line.text}`;
  });
  return [
    `--- a/${name}`,
    `+++ b/${name}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...body,
    '',
  ].join('\n');
}

// ============================================================================
// Permission → the tool call it gates
// ============================================================================

export interface GatedToolCall {
  name: string;
  input?: Record<string, unknown>;
}

/**
 * The tool call a `PermissionRequest` is holding open.
 *
 * The request itself carries only `{messageID, callID}` plus match patterns —
 * never the arguments. An approval gate that cannot show the arguments is not
 * an approval gate (memory `approval-gate-must-show-arguments`), so the
 * transcript resolves the call out of the messages it already has.
 */
export function findToolCall(
  messages: readonly SessionLogMessage[],
  tool: { messageID: string; callID: string } | undefined,
): GatedToolCall | null {
  if (!tool) return null;
  const message = messages.find((m) => m.message_id === tool.messageID);
  const call = message?.blocks.find((b) => b.type === 'tool_call' && b.call_id === tool.callID);
  if (call?.type !== 'tool_call') return null;
  return { name: call.name, input: call.input as Record<string, unknown> | undefined };
}

/** Stable, readable JSON for an approval gate. Never truncated: the whole
 *  point of the card is that the reader sees every argument. */
export function formatArguments(input: Record<string, unknown> | undefined): string[] {
  if (!input || Object.keys(input).length === 0) return [];
  try {
    return JSON.stringify(input, null, 2).split('\n');
  } catch {
    return ['<unserializable arguments>'];
  }
}

// ============================================================================
// Message order
// ============================================================================

/**
 * The thread's messages in display order: each turn's prompt, then its replies
 * — `sessionLogTurns` flattened back to a list, with the empty assistant shells
 * already dropped. Grouping is the SDK's ordering rule; re-sorting here would be
 * a second, divergent copy of it. A turn whose prompt is not loaded shows its
 * replies only: its stand-in prompt has no blocks.
 */
export function orderedMessages(turns: readonly SessionLogTurn[]): SessionLogMessage[] {
  return turns.flatMap((turn) => (turn.partial ? turn.assistant : [turn.user, ...turn.assistant]));
}
