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
  parseReadOutput,
  partOutcome,
  sessionLogOpenCall,
  stepLabel,
  type SessionLogBlock,
  type SessionLogTurn,
  type ToolCallBlock,
} from '@kortix/sdk';
import type { SessionLogBurstStep } from '@kortix/sdk';
import { burstView } from './activity';
import {
  answeredQuestionCalls,
  inlineContentItems,
  segmentInputBlocks,
  standaloneCallIdsFor,
  turnBlocks,
  turnHasSteps,
  turnSegments,
  turnWorkSplit,
  withoutRelayCalls,
} from './turn-body';
import { firstMeaningfulLine, looksLikeError, parseJsonFailure, partError, partOutput, partRawOutput, partStatus } from './tool-part-accessors';
import { readFileText } from './tools/files-search';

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
  /** A script's first comment, one line: tells two "Ran a Python script" steps apart. */
  note?: string;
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

const SCRIPT_LANGUAGES: ReadonlyArray<[RegExp, string]> = [
  [/^python[\d.]*$/, 'a Python script'],
  [/^(node|bun|deno|tsx)$/, 'a JavaScript script'],
  [/^(ba|z)?sh$/, 'a shell script'],
  [/^ruby$/, 'a Ruby script'],
];

/**
 * A shell command in words. A whole script piped into an interpreter
 * (`python3 - <<'PY' …`, `node -e "…"`) is named by its language, with its first
 * comment as the note; any other command is its first line.
 */
export function commandLabel(command: string): { object: string; note?: string } {
  const lines = command.trim().split('\n').map((line) => line.trim());
  const first = lines[0] ?? '';
  // `cd /workspace && python3 …`: the last link of the chain is what ran.
  const run = (first.split('&&').at(-1) ?? first).trim();
  const program = run.split(/\s+/)[0]?.split('/').at(-1) ?? '';
  const heredoc = /<<-?\s*['"]?(\w+)['"]?/.exec(run);
  const inline = /\s-[ce]\s+['"]/.exec(run);
  const language = SCRIPT_LANGUAGES.find(([pattern]) => pattern.test(program))?.[1];
  if (!language || (!heredoc && !inline)) return { object: first };
  const body = heredoc ? lines.slice(1).filter((line) => line !== heredoc[1]) : [inline ? run.slice(inline.index + inline[0].length) : '', ...lines.slice(1)];
  // Only a comment says what the script is for; `items = {` does not.
  const note = body.find((line) => /^(#(?!!)|\/\/)\s*\S/.test(line))?.replace(/^(#|\/\/)\s*/, '').trim();
  return { object: language, note: note ? firstMeaningfulLine(note, 80) : undefined };
}

/** A shell call's title: the agent's own words for it, else the command in words. */
function shellTitle(block: SessionLogBlock, verb: string): { title: string; note?: string } | undefined {
  if (!isCall(block) || normalizeActivityToolName(block.name) !== 'bash') return undefined;
  const input = block.input as { command?: unknown; description?: unknown } | null | undefined;
  const description = firstMeaningfulLine(input?.description, 120);
  if (description) return { title: description };
  if (typeof input?.command !== 'string' || !input.command.trim()) return undefined;
  const { object, note } = commandLabel(input.command);
  return { title: `${verb} ${object}`, note };
}

function toolTitle(block: SessionLogBlock, running: boolean): { title: string; note?: string } {
  const label = stepLabel(block);
  const verb = running ? label.running : label.verb;
  const shell = shellTitle(block, verb);
  if (shell) return shell;
  // An unregistered tool's object is its raw identifier; name it in words.
  const object = label.verb === 'Used' && isCall(block) ? narrationToolName(block.name) : label.object;
  // A batch search joins its queries with `|||`, a separator for the tool only.
  return { title: object ? `${verb} ${object.split('|||').map((query) => query.trim()).filter(Boolean).join(', ')}` : verb };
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
    ...toolTitle(block, running),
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

/**
 * What the detail's Copy button takes: the file a read returned, a command or
 * script with its output, else the output or error. A web search has none: its
 * detail is links, and its output is the raw response.
 */
export function detailCopyText(call: ToolCallBlock): string {
  const output = partOutput(call);
  const name = normalizeActivityToolName(call.name);
  if (name === 'read') return readFileText(parseReadOutput(output), output, partStatus(call)) || output;
  if (name === 'websearch' || name === 'web_search') return '';
  const input = call.input as { command?: unknown; code?: unknown } | null | undefined;
  const source = input?.command ?? input?.code;
  return [typeof source === 'string' ? source.trim() : '', (output || partError(call) || '').trim()].filter(Boolean).join('\n\n');
}

// ─── "Worked for" ────────────────────────────────────────────────────────────

/** The segment shapes a settled turn's work holds (`turnWorkSplit(...).work`). */
export type WorkSegment =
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

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set();
const EMPTY_PERMISSIONS: ReadonlyArray<{ sessionID?: string; tool?: { callID?: string } }> = [];

/**
 * Extracts a settled sub-agent report turn's folded work segments as sheet
 * steps, mirroring `SessionTurn`'s segmentation inside an agent run (relay
 * calls stripped). Still-live report turns stay visible inline, so they are
 * excluded.
 */
function reportTurnWorkSteps(turn: SessionLogTurn): ActivitySheetStep[] {
  if (turn.live || turn.compaction || turn.shell) return [];
  const blocks = turnBlocks(turn);
  const answered = answeredQuestionCalls(turn.assistant, EMPTY_CALL_IDS);
  const answeredById = new Map(answered.map((call) => [call.id, call]));
  const showInline = !turnHasSteps(blocks) && !!inlineContentItems(blocks, answeredById);
  const standalone = standaloneCallIdsFor(EMPTY_PERMISSIONS, undefined, blocks, false);
  const segments = withoutRelayCalls(turnSegments(segmentInputBlocks(blocks, answeredById, showInline), standalone));
  const split = turnWorkSplit(segments, false);
  return split ? workSheetSteps(split.work) : [];
}

/**
 * The steps of an agent run's "Worked for … · N agents" sheet, in chronological
 * order: the host turn's own folded work segments plus each settled sub-agent
 * report turn's folded work segments. When `hosted` is false (a run anchored on
 * its last report turn rather than the person's launch prompt), `runTurns` came
 * before the anchor turn, so their steps precede `hostWork`.
 */
export function runWorkSheetSteps(
  hostWork: ReadonlyArray<WorkSegment> | undefined,
  runTurns: ReadonlyArray<SessionLogTurn> | undefined,
  hosted = true,
): ActivitySheetStep[] {
  const hostSteps = hostWork && hostWork.length > 0 ? workSheetSteps(hostWork) : [];
  const reportSteps = runTurns && runTurns.length > 0 ? runTurns.flatMap(reportTurnWorkSteps) : [];
  return hosted ? [...hostSteps, ...reportSteps] : [...reportSteps, ...hostSteps];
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
