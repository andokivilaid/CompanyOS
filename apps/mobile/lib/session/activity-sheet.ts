/**
 * Pure rules behind the activity sheet — the timeline a burst's summary row
 * and a settled turn's "Worked for" row open on mobile
 * (`components/session/turn/activity-sheet.tsx`).
 *
 * One entry per tool call. Thinking never shows, so a thought is not an entry.
 * Same-family group rows are unfolded, so every call is its own entry with its
 * own detail view. Grouping and plumbing come from `burstView` (and through it
 * `mergeBurstSteps`), so the sheet lists exactly the steps the summary row
 * counts. The "Worked for" sheet (`workSheetSteps`) also lists the turn's
 * interim text, in call order: the transcript never opens that work inline.
 *
 * No React, no React Native.
 */

import {
  narrationToolName,
  normalizeActivityToolName,
  partOutcome,
  sessionLogOpenCall,
  stepLabel,
  type SessionLogBlock,
  type ToolCallBlock,
} from '@kortix/sdk';
import type { SessionLogBurstStep } from '@kortix/sdk';
import { burstView } from './activity';
import { firstMeaningfulLine, looksLikeError, parseJsonFailure, partError, partRawOutput } from './tool-part-accessors';

export interface ActivitySheetEntry {
  /** `tool`: a call (or a bare "Used" block). `text`: interim text the agent wrote between calls. */
  kind: 'tool' | 'text';
  key: string;
  /** A tool call; any other block a burst keeps (a patch summary) is a bare "Used" entry. None for text. */
  block?: SessionLogBlock;
  /** SDK step label ("Read a.ts", "Running bun test"), or the text itself. */
  title: string;
  running: boolean;
  failed: boolean;
  /** A failed call's error, one line: the muted second line under its title. */
  error?: string;
  /** The call has a body to show (`toolHasDetail`). */
  openable: boolean;
}

/** One timeline step: a burst step, or interim text in a "Worked for" sheet. */
export type ActivitySheetStep = SessionLogBurstStep | { kind: 'text'; key: string; text: string };

/** What the sheet lists: a burst's view, or a settled turn's work (`workSheetSteps`). */
export interface ActivitySheetSource {
  running: boolean;
  steps: ReadonlyArray<ActivitySheetStep>;
}

// ─── Tool ────────────────────────────────────────────────────────────────────

/** Rows that navigate or render nothing instead of showing a body. */
const NO_DETAIL_TOOLS: ReadonlySet<string> = new Set(['project_select', 'project_create', 'todoread']);

function hasValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return value !== undefined && value !== null;
}

/** The call has something to show in a detail view: arguments, output, an error, or live progress. */
export function toolHasDetail(call: ToolCallBlock): boolean {
  if (NO_DETAIL_TOOLS.has(normalizeActivityToolName(call.name).replace(/^oc[-_]/, '').replace(/-/g, '_'))) return false;
  if (call.status !== 'complete') return true;
  if (hasValue(partRawOutput(call))) return true;
  const input = call.input;
  return typeof input === 'object' && input !== null && Object.values(input).some(hasValue);
}

const isCall = (block: SessionLogBlock): block is ToolCallBlock => block.type === 'tool_call';

function toolRunning(block: SessionLogBlock, burstRunning: boolean): boolean {
  return burstRunning && isCall(block) && (block.status === 'pending' || block.status === 'running');
}

function toolTitle(block: SessionLogBlock, running: boolean): string {
  const label = stepLabel(block);
  const verb = running ? label.running : label.verb;
  // An unregistered tool's object is its raw identifier; name it in words.
  const object = label.verb === 'Used' && isCall(block) ? narrationToolName(block.name) : label.object;
  return object ? `${verb} ${object}` : verb;
}

/** A failed call's error in one line: the thrown error, else the error the call returned. */
export function toolErrorLine(call: ToolCallBlock): string | undefined {
  const thrown = partError(call);
  if (thrown) return firstMeaningfulLine(thrown, 160) || undefined;
  const output = partRawOutput(call);
  if (typeof output !== 'string' || !output.trim()) return undefined;
  const returned = parseJsonFailure(output)?.errorSummary ?? (looksLikeError(output) ? output : undefined);
  return returned ? firstMeaningfulLine(returned, 160) || undefined : undefined;
}

function toolEntry(given: SessionLogBlock, burstRunning: boolean): ActivitySheetEntry {
  // A call the closure rule closed reads as the open call it was, as its row does.
  const block = isCall(given) ? sessionLogOpenCall(given) : given;
  const running = toolRunning(block, burstRunning);
  const failed = isCall(block) && !running && partOutcome(block) !== 'ok';
  return {
    kind: 'tool',
    key: block.id,
    block,
    title: toolTitle(block, running),
    running,
    failed,
    error: failed && isCall(block) ? toolErrorLine(block) : undefined,
    openable: isCall(block) && toolHasDetail(block),
  };
}

export function activitySheetEntries(view: ActivitySheetSource): ActivitySheetEntry[] {
  return view.steps.flatMap<ActivitySheetEntry>((step) => {
    if (step.kind === 'thought') return [];
    if (step.kind === 'text') {
      return [{ kind: 'text', key: step.key, title: step.text, running: false, failed: false, openable: false }];
    }
    if (step.kind === 'group') return step.blocks.map((call) => toolEntry(call, view.running));
    return [toolEntry(step.block, view.running)];
  });
}

// ─── "Worked for" ────────────────────────────────────────────────────────────

/** The segment shapes a settled turn's work holds (`turnWorkSplit(...).work`). */
type WorkSegment =
  | { kind: 'burst'; blocks: ReadonlyArray<SessionLogBlock> }
  | { kind: 'standalone'; block: ToolCallBlock }
  | { kind: 'text'; block: { id: string; text: string } };

/**
 * The steps of a settled turn's work, in call order, for the sheet its
 * "Worked for" row opens: each burst's steps, each standalone call, and each
 * interim text. A settled turn has nothing running.
 */
export function workSheetSteps(work: ReadonlyArray<WorkSegment>): ActivitySheetStep[] {
  return work.flatMap<ActivitySheetStep>((segment) => {
    if (segment.kind === 'burst') return burstView(segment.blocks, false).steps;
    if (segment.kind === 'standalone') return [{ kind: 'block', key: segment.block.id, block: segment.block }];
    const text = segment.block.text.trim();
    return text ? [{ kind: 'text', key: segment.block.id, text }] : [];
  });
}

/** Every tool call id in a sheet's steps: the calls a permission prompt can name. */
export function sheetCallIds(steps: ReadonlyArray<ActivitySheetStep>): string[] {
  return steps.flatMap((step) => {
    if (step.kind === 'group') return step.blocks.map((call) => call.call_id);
    if (step.kind === 'block' && isCall(step.block)) return [step.block.call_id];
    return [];
  });
}

// ─── Ownership ───────────────────────────────────────────────────────────────

/**
 * A burst row still owns the open sheet when it shares any block with it. A
 * burst re-keys when its first block leaves (a call split out for a permission
 * prompt), so block identity, not the row, decides.
 */
export function ownsBurst(openBlockIds: ReadonlyArray<string>, blocks: ReadonlyArray<{ id: string }>): boolean {
  const openSet = new Set(openBlockIds);
  return blocks.some((block) => openSet.has(block.id));
}

/** A permission prompt waits on a call the sheet showed: the sheet must get out of its way. */
export function burstHasPendingPermission(
  callIds: ReadonlyArray<string>,
  permissions: ReadonlyArray<{ tool?: { callID: string } }>,
): boolean {
  const callIdSet = new Set(callIds);
  return permissions.some((permission) => Boolean(permission.tool && callIdSet.has(permission.tool.callID)));
}
