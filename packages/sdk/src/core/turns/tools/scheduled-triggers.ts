/**
 * The schedules a tool call armed, and whether each one fires on its own.
 *
 * An agent sets a loop or a runtime trigger with the `kortix_schedules` tool
 * (`follow_up`, `wake_on`, `create`), or with `kortix loop …` / `kortix
 * triggers add …` in its shell. While the workspace pauses its triggers, that
 * row is stored but will not fire. A client reads the rows here, then the live
 * state (`getSchedulingState`), and draws the paused notice under the call
 * with its Resume and "Run just this one" actions.
 *
 * The tool answers `data.trigger_ref` and `data.scheduling`, for a create
 * and for a `resume`. A shell command
 * counts only with `--json`: its own JSON output is the created row,
 * `scheduling` included. A row whose call reported no `scheduling` (an older
 * server, an old transcript, a shell run without `--json`) draws no card.
 *
 * A `list` (or a `get` / `status` read) names rows it did not arm: the
 * follow-ups and wake-ons of this session that are on (`data.follow_ups`,
 * `data.wake_ons`), marked `listed`. The project's own schedules are not this
 * session's and never count. A listed row with no reported state (an older
 * server) still counts: the live state alone decides whether a card shows.
 *
 * `schedulingPauseNotice` is the one rule every client draws the card by.
 *
 * Pure data → data, no framework.
 */
import type { ToolCallBlock } from '../../session-log/types';
import type { ScheduledTriggerRef, SchedulingState, WorkspaceSchedulingState } from '../../rest/projects-client/scheduling';
import { kortixPlatformTool, parseKortixToolResult } from './kortix-tool-card';
import { toolKind } from '../tool-kind';

/** One armed row, with the state the call saw (null when the call reported none). */
export interface ScheduledTriggerCall extends ScheduledTriggerRef {
  scheduling: SchedulingState | null;
  /**
   * The call listed this row (`list`, `get`, `status`); it did not arm it. A
   * listed row with no reported state still counts as held: the live state
   * decides.
   */
  listed?: true;
}

/** The ids the API issues for runtime rows. `automation.` is the name before the rename. */
const RUNTIME_ID = /^(?:reminder|trigger|automation)\.[0-9a-f]{12}$/;

/**
 * The `kortix_schedules` actions that leave a row set to fire later: a create,
 * and a resume (a row resumed while the workspace pauses its triggers still
 * fires on no switch).
 */
const ARMING_ACTIONS = new Set(['follow_up', 'wake_on', 'create', 'resume']);

/** The `kortix_schedules` actions that read rows back: this session's rows in them count too. */
const LISTING_ACTIONS = new Set(['list', 'get', 'status']);

/** A row state that fires on its own when no pause holds it. `held`: on, but held by a pause. */
const ON_STATES = new Set(['active', 'held']);

const kindOf = (id: string): ScheduledTriggerCall['kind'] => (id.startsWith('reminder.') ? 'reminder' : 'runtime');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BOOLEAN_KEYS = ['paused', 'account_paused', 'project_paused', 'exempt', 'can_resume_account', 'can_resume_project', 'can_exempt'] as const;

/** A `scheduling` object when every field is a boolean, else null (an older server, or garbage). */
function schedulingOf(value: unknown): SchedulingState | null {
  if (!isRecord(value)) return null;
  return BOOLEAN_KEYS.every((key) => typeof value[key] === 'boolean') ? (value as unknown as SchedulingState) : null;
}

function call(id: string, sessionId: unknown, scheduling: unknown): ScheduledTriggerCall {
  return {
    kind: kindOf(id),
    id,
    ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
    scheduling: schedulingOf(scheduling),
  };
}

/**
 * This session's rows a listing named that are on and not exempt: the
 * follow-ups and the wake-ons. `data.scheduling` is the workspace state the
 * listing saw (no rights); a listing without it reports none.
 */
function listedRows(data: Record<string, unknown>): ScheduledTriggerCall[] {
  const seen = isRecord(data.scheduling) && typeof data.scheduling.paused === 'boolean' ? data.scheduling : null;
  const own = [data.follow_ups, data.wake_ons].flatMap((rows) => (Array.isArray(rows) ? rows : []));
  return own.flatMap((row) => {
    if (!isRecord(row) || typeof row.id !== 'string' || !RUNTIME_ID.test(row.id)) return [];
    const state = typeof row.state === 'string' ? row.state : 'active';
    if (!ON_STATES.has(state) || row.enabled === false || row.pause_exempt === true) return [];
    const scheduling: SchedulingState | null = seen
      ? {
          paused: seen.paused === true,
          account_paused: seen.account_paused === true,
          project_paused: seen.project_paused === true,
          exempt: false,
          can_resume_account: false,
          can_resume_project: false,
          can_exempt: false,
        }
      : null;
    const sessionId = typeof row.session_id === 'string' && row.session_id ? row.session_id : undefined;
    return [{ kind: kindOf(row.id), id: row.id, ...(sessionId ? { sessionId } : {}), scheduling, listed: true as const }];
  });
}

// ─── the shell command ──────────────────────────────────────────────────────

/** Words that may lead a simple command without being it: `env X=1 kortix …`, `exec kortix …`. */
const PREFIX_WORDS = new Set(['{', '!', 'env', 'exec', 'command', 'time', 'nohup']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
/** A shell option cluster that holds `-c`: `-c`, `-lc`, `-ec`. */
const SCRIPT_OPTION = /^-[a-zA-Z]*c[a-zA-Z]*$/;
/**
 * The CLI's global flags that take a value in the next word (`kortix --host dev
 * loop …`): `LEADING_GLOBAL_FLAGS` in the CLI's `command-argv.ts`.
 */
const GLOBAL_VALUE_FLAGS = new Set(['--host', '--project', '--workspace']);
const baseName = (word: string) => word.slice(word.lastIndexOf('/') + 1);

/**
 * A script cut into simple commands, each a list of words with quotes removed.
 * Commands end at `;`, `&&`, `||`, `&`, a newline or a parenthesis outside
 * quotes. A pipeline stays one command; `|` is kept as a word.
 */
function simpleCommands(script: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    const next = script[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined && '"\\$`'.includes(next)) {
        word += next;
        i++;
      } else if (ch === '"') quote = null;
      else word += ch;
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      if (next !== '\n') word += next;
      inWord = true;
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === ';' || ch === '\n' || ch === '(' || ch === ')') {
      endCommand();
    } else if (ch === '&') {
      endCommand();
      if (next === '&') i++;
    } else if (ch === '|') {
      if (next === '|') {
        endCommand();
        i++;
      } else {
        endWord();
        words.push('|');
      }
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** One simple command without its leading assignments and prefixes; `bash -c "…"` as the commands of its script. */
function expand(words: string[], depth: number): string[][] {
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i]!) || PREFIX_WORDS.has(words[i]!))) i++;
  const rest = words.slice(i);
  if (rest.length > 0 && SHELLS.has(baseName(rest[0]!)) && depth < 3) {
    const option = rest.findIndex((word, index) => index > 0 && SCRIPT_OPTION.test(word));
    const script = option > 0 ? rest[option + 1] : undefined;
    if (script !== undefined) return simpleCommands(script).flatMap((inner) => expand(inner, depth + 1));
  }
  return rest.length > 0 ? [rest] : [];
}

interface KortixRun {
  /** It creates a loop or a runtime trigger. */
  arming: boolean;
}

/** A `kortix …` command with `--json`, or null for any other command (which prints no JSON the reader counts). */
function kortixJsonRun(words: string[]): KortixRun | null {
  const pipe = words.indexOf('|');
  const own = pipe < 0 ? words : words.slice(0, pipe);
  if (own.length === 0 || baseName(own[0]!) !== 'kortix' || !own.includes('--json')) return null;
  let i = 1;
  while (i < own.length && own[i]!.startsWith('-')) i += GLOBAL_VALUE_FLAGS.has(own[i]!) ? 2 : 1;
  const [group, verb] = [own[i], own[i + 1]];
  const arming =
    group === 'loop' ||
    group === 'remind' ||
    (['loops', 'reminders', 'triggers', 'automations'].includes(group ?? '') && (verb === 'add' || verb === 'create'));
  return { arming };
}

/** Every top-level JSON value (`{…}` or `[…]`) in `text`, in order. Text between them is skipped. */
function jsonValues(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === '{' || ch === '[') {
      if (depth === 0) start = i;
      depth++;
    } else if ((ch === '}' || ch === ']') && depth > 0) {
      depth--;
      if (depth === 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)));
        } catch {
          // Not JSON: brackets in plain output.
        }
      }
    }
  }
  return out;
}

/**
 * The rows a shell command created. Each `kortix … --json` command prints one
 * JSON value, in order; the value of an arming command is the row it created.
 * A listing or a read chained before or after it adds nothing. When the
 * values do not line up one to one with the commands (one failed and printed
 * nothing), the reader takes none: no card beats a wrong one.
 */
function shellRows(command: string, output: string): ScheduledTriggerCall[] {
  const runs = simpleCommands(command)
    .flatMap((words) => expand(words, 0))
    .map(kortixJsonRun)
    .filter((run): run is KortixRun => run !== null);
  if (!runs.some((run) => run.arming)) return [];
  const values = jsonValues(output);
  if (values.length !== runs.length) return [];
  return runs.flatMap((run, index) => {
    const row = values[index];
    if (!run.arming || !isRecord(row) || typeof row.id !== 'string' || !RUNTIME_ID.test(row.id)) return [];
    const target = isRecord(row.target) ? row.target : {};
    return [call(row.id, row.session_id ?? target.session_id, row.scheduling)];
  });
}

const resultText = (result: ToolCallBlock['result']): string =>
  (result?.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

/** A shell exit code that says the command failed. */
const exitedNonZero = (exit: unknown): boolean => typeof exit === 'number' && exit !== 0;

/**
 * The loops and runtime triggers a session-log tool call armed, in order:
 * none for a call that failed, is still running (no id yet), or armed nothing.
 */
export function toolCallScheduledTriggers(
  block: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>,
): ScheduledTriggerCall[] {
  if (block.status !== 'complete' || block.result?.is_error || exitedNonZero(block.result?.exit_code)) return [];
  const input = isRecord(block.input) ? block.input : {};
  if (kortixPlatformTool(block.name) === 'kortix_schedules') {
    const parsed = parseKortixToolResult(resultText(block.result), block.name);
    if (!parsed?.ok) return [];
    const data = isRecord(parsed.data) ? parsed.data : {};
    if (LISTING_ACTIONS.has(parsed.action)) return listedRows(data);
    if (!ARMING_ACTIONS.has(parsed.action)) return [];
    const ref = isRecord(data.trigger_ref) ? data.trigger_ref : null;
    const id = typeof ref?.id === 'string' ? ref.id : typeof data.id === 'string' ? data.id : '';
    if (!RUNTIME_ID.test(id)) return [];
    return [call(id, ref?.session_id, data.scheduling)];
  }
  if (toolKind(block.name) !== 'bash') return [];
  const command = typeof input.command === 'string' ? input.command : '';
  return shellRows(command, resultText(block.result));
}

// ─── the card ───────────────────────────────────────────────────────────────

/**
 * The rows that may be held by a pause: the call reported them paused and
 * not exempt, or it reported no state at all. A row with no reported state
 * (a daemon older than the card, an older listing) still counts: the live
 * state and the stored row decide (`schedulingPauseNotice`). A row the call
 * reported armed while triggers ran never counts.
 */
export function pausedScheduledTriggers(triggers: readonly ScheduledTriggerCall[]): ScheduledTriggerCall[] {
  return triggers.filter((trigger) => trigger.scheduling === null || (trigger.scheduling.paused && !trigger.scheduling.exempt));
}

/** The part of a stored trigger row (`getRuntimeTrigger`, `listUnifiedTriggers`) the card reads. */
export interface SchedulingPauseNoticeRow {
  id: string;
  /** A person let it run while paused. */
  pause_exempt?: boolean;
  /** The row itself is on. A row paused by itself fires on no switch, so it cannot run just this one. */
  enabled?: boolean;
  /** A failure or a run cap paused it: it fires on no switch either. */
  auto_paused?: boolean;
  /** Only a `schedule` can run while paused. */
  source?: { type?: string } | null;
  /** `done`: a one-shot that already fired. It has nothing left to hold. */
  state?: string;
}

export type SchedulingPauseNotice =
  | { kind: 'hidden' }
  /** Every held row of the call runs while paused: one quiet line. */
  | { kind: 'exempt' }
  | {
      kind: 'paused';
      /** The rows that wait for a resume, in call order. */
      pending: ScheduledTriggerCall[];
      /** The switches a resume turns off: every switch that is on. */
      resume: { account: boolean; project: boolean };
      /** The viewer may turn off every switch that is on. One switch left on still stops the row. */
      canResume: boolean;
      /** The viewer may let every pending row run while paused, and each one is a schedule. */
      canExempt: boolean;
    };

const HIDDEN: SchedulingPauseNotice = { kind: 'hidden' };

/**
 * What the paused card under one tool call shows. Every client draws it by
 * this rule:
 *
 * 1. Only rows the call reported held, or reported no state for
 *    (`pausedScheduledTriggers`), count.
 * 2. The live state (`getSchedulingState`) must still say paused; `undefined`
 *    (loading, or the read failed) draws nothing.
 * 3. The stored rows (one `getRuntimeTrigger` read per row) must have
 *    loaded; `undefined` draws nothing. A row missing from them was removed:
 *    it draws nothing, and so does a one-shot that already fired (`state:
 *    'done'`). A row with no reported state counts only while the
 *    stored row is on (`enabled`, not `auto_paused`): a row off by itself,
 *    such as an agent schedule saved paused until tested, fires on no switch.
 * 4. A row stored exempt, or exempted in this view (`exemptIds`), reads as
 *    the quiet line once every held row is.
 * 5. "Run just this one" needs the viewer's live right, and every pending
 *    row a schedule source that is on (`enabled`, not `auto_paused`): a
 *    webhook or an event never runs while paused, and a row paused by itself
 *    fires on no switch.
 */
export function schedulingPauseNotice(input: {
  triggers: readonly ScheduledTriggerCall[];
  live: WorkspaceSchedulingState | undefined;
  rows: readonly SchedulingPauseNoticeRow[] | undefined;
  exemptIds?: ReadonlySet<string>;
}): SchedulingPauseNotice {
  const { live, rows, exemptIds } = input;
  const held = pausedScheduledTriggers(input.triggers);
  if (held.length === 0 || !live?.paused || !rows) return HIDDEN;
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const present = held.filter((trigger) => {
    const row = byId.get(trigger.id);
    if (!row || row.state === 'done') return false;
    return trigger.scheduling !== null || (row.enabled !== false && row.auto_paused !== true);
  });
  if (present.length === 0) return HIDDEN;
  const pending = present.filter((trigger) => byId.get(trigger.id)?.pause_exempt !== true && !exemptIds?.has(trigger.id));
  if (pending.length === 0) return { kind: 'exempt' };
  return {
    kind: 'paused',
    pending,
    resume: { account: live.account_paused, project: live.project_paused },
    canResume: (!live.account_paused || live.can_resume_account) && (!live.project_paused || live.can_resume_project),
    canExempt:
      live.can_exempt &&
      pending.every((trigger) => {
        const row = byId.get(trigger.id);
        return row?.source?.type === 'schedule' && row.enabled === true && row.auto_paused !== true;
      }),
  };
}
