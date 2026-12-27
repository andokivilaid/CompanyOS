import { parsePeerMessagePrompt, type PeerMessagePromptInfo } from './peer-message-prompt';
import { extractSessionReport } from './session-report';
import { textBetween } from './text-scan';

/**
 * The notices the API delivers into a session as a prompt, written by
 * `subagentNoticeText` in `apps/api/src/projects/subagent-notice.ts`. A host
 * draws each as a one-line row instead of a turn the person typed:
 *
 *   A background subagent you started has finished. This message is from the platform, not from the user.
 *   (or) Your teammate <handle> finished its turn and is idle. This message is from the platform, not from the user.
 *   task_id: <child session id>
 *   status: completed | error | failed | stopped
 *
 *   <kortix_system type="session-report" source="subagent"><session-report>…</session-report></kortix_system>
 *
 *   Tasks <handle> still owns: #3 subject (in progress); … .   (a teammate only)
 *   …
 *
 * `apps/api/src/projects/session-notice-batch.ts` coalesces the notices that
 * arrive together into one prompt, joined by a blank line (at most 20): these,
 * and the idle notice a `send_message({ notify_when_idle })` asked for
 * (`peerMessagePromptText` kind `idle_notice`).
 */
export interface SubagentNotice {
  /** `teammate`: a teammate of an agent team went idle; `subagent`: a background subagent ended. */
  kind: 'subagent' | 'teammate';
  sessionId: string;
  status: 'completed' | 'failed' | 'stopped';
  /** A teammate's handle, from its lead line; null for a subagent. */
  handle: string | null;
  /** The project agent the child ran as, or null. */
  agent: string | null;
  /** The child's title, without the "(@agent subagent)" suffix, or null. */
  title: string | null;
  /** The child's final report (Markdown), or its error. */
  result: string;
  /** The first line of `result` that holds words. */
  excerpt: string;
  /** A teammate's unfinished tasks ("#3 Write the fix (in progress); #4 …"), or null when it owns none. */
  ownedTasks: string | null;
}

/**
 * A background task's notice, which the session's own box posts (`POST /task-notices`): a Monitor's
 * event lines, or its end. Written by kortixd `harness/pi/kortix-harness/monitor.ts`:
 *
 *   This message is from the platform, not from the user.
 *   Monitor <task id> (<description>):
 *   <the lines it printed, or "It ended (exit 0).">
 */
export interface TaskNotice {
  taskId: string;
  description: string;
  /** Every line of the event. */
  text: string;
  /** Its first line with words. */
  excerpt: string;
}

/** One notice of a delivered notice prompt. */
export type NoticeBatchItem =
  | { kind: 'subagent' | 'teammate'; notice: SubagentNotice }
  | { kind: 'peer_idle'; info: PeerMessagePromptInfo };

/** One notice of a delivered notice prompt, background task notices included ({@link parseNotices}). */
export type NoticeItem = NoticeBatchItem | { kind: 'task'; task: TaskNotice };

const SUBAGENT_LEAD = 'A background subagent you started has finished.';
const TEAMMATE_LEAD = /^Your teammate (\S+) finished its turn and is idle\./;
const PEER_IDLE_HEAD = '[idle notice from ';
const TASK_LEAD = 'This message is from the platform, not from the user.\n';
const TASK_HEAD = /^Monitor (\S+) \((.*)\):$/;

/** A task notice, or null when `piece` is anything else. */
function parseTaskNotice(piece: string): TaskNotice | null {
  if (!piece.startsWith(TASK_LEAD)) return null;
  const [head = '', ...rest] = piece.slice(TASK_LEAD.length).split('\n');
  const match = TASK_HEAD.exec(head.trim());
  if (!match) return null;
  const text = rest.join('\n').trim();
  return { taskId: match[1]!, description: match[2]!, text, excerpt: noticeFirstLine(text) };
}
const STATUSES = new Set(['completed', 'failed', 'stopped']);
/** `session-notice-batch.ts` `NOTICE_BATCH_MAX`; a longer prompt is not a batch it wrote. */
const MAX_NOTICES = 20;

function block(text: string, tag: string): string | null {
  return textBetween(text, `<${tag}>`, `</${tag}>`)?.trim() ?? null;
}

/** The first line with words, without Markdown heading, list and emphasis marks. */
export function noticeFirstLine(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)/, '')
      .replace(/[*_`]+/g, '')
      .trim();
    if (line) return line;
  }
  return '';
}

/** The background subagent or teammate notice a text carries (one notice, not a batch), or null. */
export function parseSubagentNotice(text: string | null | undefined): SubagentNotice | null {
  if (!text) return null;
  const body = text.trimStart();
  const teammate = TEAMMATE_LEAD.exec(body);
  if (!teammate && !body.startsWith(SUBAGENT_LEAD)) return null;
  const report = extractSessionReport(body);
  const head = body.slice(0, 600);
  const sessionId = /^task_id:\s*(\S+)/m.exec(head)?.[1] ?? report?.sessionId ?? '';
  if (!sessionId) return null;
  const stated = /^status:\s*(\w+)/m.exec(head)?.[1];
  // The API writes `error` for a turn that ended on an error; it reads as a failure.
  const normalized = stated === 'error' ? 'failed' : stated;
  const status: SubagentNotice['status'] =
    normalized && STATUSES.has(normalized)
      ? (normalized as SubagentNotice['status'])
      : report?.status === 'FAILED'
        ? 'failed'
        : 'completed';
  const resultXml = report?.result ?? '';
  const answer = block(resultXml, 'task_result');
  const error = block(resultXml, 'task_error');
  const result = (status === 'completed' ? answer : (error ?? answer)) ?? resultXml;
  const title = report?.prompt?.replace(/\s*\(@[^)]*\bsubagent\)\s*$/i, '').trim() || null;
  const handle = teammate?.[1] ?? null;
  const owned = handle ? /^Tasks \S+ still owns: (.+?)\.?$/m.exec(body)?.[1]?.trim() : undefined;
  return {
    kind: teammate ? 'teammate' : 'subagent',
    sessionId,
    status,
    handle,
    agent: report?.project?.trim() || null,
    title,
    result,
    excerpt: noticeFirstLine(result),
    ownedTasks: owned || null,
  };
}

/** True when a notice of any kind starts at `index` of `text`. */
function startsNotice(text: string, index: number): boolean {
  return (
    text.startsWith(SUBAGENT_LEAD, index) ||
    text.startsWith(PEER_IDLE_HEAD, index) ||
    (text.startsWith(TASK_LEAD, index) && parseTaskNotice(text.slice(index, index + 600)) !== null) ||
    (text.startsWith('Your teammate ', index) && TEAMMATE_LEAD.test(text.slice(index, index + 300)))
  );
}

/**
 * The notices a delivered prompt carries, in order, or null when the prompt is
 * anything else. A notice starts at the start of the prompt or right after the
 * blank line that joins two notices, so a notice line quoted inside a report
 * never splits one. Every piece must parse: one that does not makes the whole
 * prompt "not a batch", and it renders as the turn it is.
 */
/** The blocks a notice quotes verbatim from its child: a lead inside one starts nothing. */
const QUOTE_TAGS = ['kortix_system', 'task_result', 'task_error'] as const;

function count(text: string, needle: string): number {
  let n = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) n += 1;
  return n;
}

/** `index` lies inside an open `<kortix_system>`, `<task_result>` or `<task_error>` block. */
function insideQuote(body: string, index: number): boolean {
  const before = body.slice(0, index);
  return QUOTE_TAGS.some((tag) => count(before, `<${tag}`) > count(before, `</${tag}>`));
}

/**
 * {@link parseNotices} without background task notices: a prompt that carries one is not a batch here,
 * as before task notices existed, so a host that reads only these kinds keeps its exact behavior.
 */
export function parseNoticeBatch(text: string | null | undefined): NoticeBatchItem[] | null {
  const items = parseNotices(text);
  return items && items.every((item): item is NoticeBatchItem => item.kind !== 'task') ? items : null;
}

/**
 * The notices a delivered prompt carries, in order, background task notices included, or null when
 * the prompt is anything else. The same rules as {@link parseNoticeBatch}.
 */
export function parseNotices(text: string | null | undefined): NoticeItem[] | null {
  if (!text) return null;
  const body = text.trim();
  if (!startsNotice(body, 0)) return null;
  const starts = [0];
  for (let at = body.indexOf('\n\n'); at !== -1; at = body.indexOf('\n\n', at + 2)) {
    // Several blank lines in a row: the notice starts at the first non-newline.
    let index = at + 2;
    while (body[index] === '\n') index += 1;
    // A lead inside a quoted report is the report's words, not a new notice: a child's
    // report could otherwise forge a row (and the session id a click opens).
    if (index > starts[starts.length - 1]! && startsNotice(body, index) && !insideQuote(body, index)) starts.push(index);
    if (starts.length > MAX_NOTICES) return null;
  }
  const items: NoticeItem[] = [];
  for (const [i, start] of starts.entries()) {
    const piece = body.slice(start, starts[i + 1] ?? body.length).trim();
    if (piece.startsWith(PEER_IDLE_HEAD)) {
      const info = parsePeerMessagePrompt(piece);
      if (!info || info.kind !== 'idle_notice') return null;
      items.push({ kind: 'peer_idle', info });
      continue;
    }
    if (piece.startsWith(TASK_LEAD)) {
      const task = parseTaskNotice(piece);
      if (!task) return null;
      items.push({ kind: 'task', task });
      continue;
    }
    const notice = parseSubagentNotice(piece);
    if (!notice) return null;
    items.push({ kind: notice.kind, notice });
  }
  return items;
}
