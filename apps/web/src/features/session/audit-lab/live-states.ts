/**
 * The in-flight states the audit lab forces over a saved session, as the
 * records and requests the live stream would deliver: a working turn (streaming
 * reasoning and text, every tool in its pending and running state), the
 * queued prompt behind it, and a turn that failed with a chosen error.
 *
 * Built from the COR-91 parity fixture's working turn (`SESSION_FIXTURE`), moved
 * onto the session's root thread with fresh message ids, so each apply adds new
 * records and a reset tombstones exactly those. React-free and network-free.
 */

import { AUDIT_TURN_ERRORS, SESSION_FIXTURE } from '@kortix/shared/session-fixture';
import { sessionLogOfV1Rows, type SessionLogMessage } from '@kortix/sdk';

type Json = Record<string, unknown>;
type Row = { info: Json; parts: Json[] };

/** The queued prompt's provisional seq: the box serves the last queued prompt here (`store.ts`, "the queued seq"). */
const QUEUED_SEQ = Number.MAX_SAFE_INTEGER;

export interface LabTarget {
  /** The Kortix session id (the session log store's key). */
  sessionId: string;
  /** The root thread id: the runtime session id. Statuses and requests key on it. */
  rootThreadId: string;
  /** The highest seq the root thread holds; injected records take the seqs above it. */
  maxSeq: number;
}

export interface LabInjection {
  messages: SessionLogMessage[];
}

const EMPTY: LabInjection = { messages: [] };

const fixtureRows = SESSION_FIXTURE.messages as unknown as Row[];

/** The working turn's prompt and its open reply (the fixture's `live` message). */
function workingRows(): { prompt: Row; reply: Row; queued: Row } {
  const start = fixtureRows.findIndex((m) => m.info.id === SESSION_FIXTURE.working.userMessageId);
  const tail = fixtureRows.slice(start);
  const reply = tail.find((m) => m.info.role === 'assistant' && !(m.info.time as { completed?: number }).completed);
  const queued = tail.filter((m) => m.info.role === 'user').at(-1);
  if (!reply || !queued) throw new Error('The session fixture has no working turn');
  return { prompt: tail[0]!, reply, queued };
}

/**
 * Moves fixture rows onto the target's root thread: the fixture's root id and
 * every message id get the lab's, so the injected records never collide with a
 * saved one or with an earlier apply (`nonce`).
 */
function rehome<T>(value: T, target: LabTarget, nonce: string, ids: readonly string[]): T {
  let json = JSON.stringify(value).replaceAll(SESSION_FIXTURE.sessionId, target.rootThreadId);
  for (const id of ids) json = json.replaceAll(id, `${id}Lab${nonce}`);
  return JSON.parse(json) as T;
}

/** v1 rows → session-log records on the root thread, numbered above `maxSeq` (the open reply stays `streaming`). */
function toRecords(rows: Row[], target: LabTarget, seqBase = target.maxSeq): SessionLogMessage[] {
  const log = sessionLogOfV1Rows(target.sessionId, target.rootThreadId, rows as never);
  return (log.threads[0]?.messages ?? []).map((m, i) => ({ ...m, seq: seqBase + i + 1 }));
}

/**
 * A working turn: the prompt and its open reply (streaming reasoning and text,
 * every tool pending and running). The question and permission it would wait on
 * are parked asks the lab writes separately: those render without a box.
 */
export function workingTurn(target: LabTarget, nonce: string): LabInjection {
  const { prompt, reply } = workingRows();
  const rows = rehome([prompt, reply], target, nonce, [prompt.info.id as string, reply.info.id as string]);
  return { messages: toRecords(rows, target) };
}

/** A prompt waiting behind the running turn, at the queued seq. */
export function queuedPrompt(target: LabTarget, nonce: string): LabInjection {
  const { queued } = workingRows();
  const rows = rehome([queued], target, nonce, [queued.info.id as string]);
  return { ...EMPTY, messages: toRecords(rows, target, QUEUED_SEQ - 1) };
}

/** A finished turn whose reply failed with `errorKey` (`AUDIT_TURN_ERRORS`), at the end of the thread. */
export function failedTurn(target: LabTarget, nonce: string, errorKey: string): LabInjection {
  const spec = AUDIT_TURN_ERRORS.find((e) => e.key === errorKey) ?? (errorKey === 'aborted' ? ABORTED : null);
  if (!spec) return EMPTY;
  const now = Date.now();
  const userId = `msg_ffffffffff01Lab${nonce}`;
  const replyId = `msg_ffffffffff02Lab${nonce}`;
  const root = target.rootThreadId;
  const rows: Row[] = [
    {
      info: { id: userId, sessionID: root, role: 'user', time: { created: now - 4_000 }, agent: 'mykortix', model: { providerID: 'kortix', modelID: 'codex/gpt-6.1-sol' } },
      parts: [{ id: `prt_${userId}`, sessionID: root, messageID: userId, type: 'text', text: spec.prompt }],
    },
    {
      info: {
        id: replyId,
        sessionID: root,
        role: 'assistant',
        time: { created: now - 3_000, completed: now - 1_000 },
        parentID: userId,
        modelID: 'codex/gpt-6.1-sol',
        providerID: 'kortix',
        mode: 'build',
        agent: 'mykortix',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error: spec.error,
      },
      parts: [{ id: `prt_${replyId}`, sessionID: root, messageID: replyId, type: 'step-start' }],
    },
  ];
  return { ...EMPTY, messages: toRecords(rows, target) };
}

const ABORTED = {
  key: 'aborted',
  label: 'Stopped by the user',
  prompt: 'Remove the Redis client everywhere.',
  error: { name: 'MessageAbortedError', code: 'aborted', data: { message: 'The operation was aborted.' } },
};

/** The lab's live-error choices: every class the transcript shows, plus a stop. */
export const LAB_ERRORS = [...AUDIT_TURN_ERRORS.map(({ key, label }) => ({ key, label })), { key: ABORTED.key, label: ABORTED.label }];

/** Retry status the working turn reads while forced to retry. */
export function retryStatus(): { type: 'retry'; attempt: number; message: string; next: number } {
  return { ...SESSION_FIXTURE.working.retryStatus, next: Date.now() + 20_000 };
}

/** A turn whose `workflow` call is still running: phases in progress and agents in every live state. */
export function runningWorkflow(target: LabTarget, nonce: string): LabInjection {
  const now = Date.now();
  const root = target.rootThreadId;
  const userId = `msg_ffffffffff03Lab${nonce}`;
  const replyId = `msg_ffffffffff04Lab${nonce}`;
  const labels = ['Home', 'Pricing', 'Enterprise', 'Docs index', 'Changelog', 'Careers', 'Security', 'Customers', 'Integrations', 'Blog index', 'About', 'Contact'];
  const agents = labels.map((label, i) => {
    const status = i < 4 ? 'done' : i < 9 ? 'running' : 'starting';
    return {
      id: `a${i + 1}`,
      label,
      phase: 'Audit pages',
      status,
      model: i % 2 ? 'anthropic/claude-sonnet-5-5' : 'codex/gpt-6.1-sol',
      startedAt: now - 120_000 + i * 6_000,
      ...(status === 'done' ? { endedAt: now - 30_000 + i * 2_000, summary: `${i + 1} fixes found.` } : {}),
      ...(i === 7 ? { quietSince: now - 95_000 } : {}),
      ...(i === 8 ? { attempt: 2 } : {}),
    };
  });
  const metadata = {
    runId: `wfr_live_${nonce}`,
    title: 'Audit 12 marketing pages',
    status: 'running',
    startedAt: now - 120_000,
    maxAgents: 12,
    phases: [
      { title: 'Audit pages', status: 'running' },
      { title: 'Merge findings', status: 'pending' },
      { title: 'Open the fix PR', status: 'pending' },
    ],
    agents,
    logs: ['Found 12 pages', 'Audits done: 4 of 12', 'Contact is still starting'],
  };
  const rows: Row[] = [
    {
      info: { id: userId, sessionID: root, role: 'user', time: { created: now - 125_000 }, agent: 'mykortix', model: { providerID: 'kortix', modelID: 'codex/gpt-6.1-sol' } },
      parts: [{ id: `prt_${userId}`, sessionID: root, messageID: userId, type: 'text', text: 'Audit all 12 marketing pages and open one PR with the fixes.' }],
    },
    {
      info: { id: replyId, sessionID: root, role: 'assistant', time: { created: now - 122_000 }, parentID: userId, modelID: 'codex/gpt-6.1-sol', providerID: 'kortix', mode: 'build', agent: 'mykortix', path: { cwd: '/workspace', root: '/workspace' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      parts: [
        { id: `prt_${replyId}_s`, sessionID: root, messageID: replyId, type: 'step-start' },
        {
          id: `prt_${replyId}_w`,
          sessionID: root,
          messageID: replyId,
          type: 'tool',
          callID: `call_${replyId}`,
          tool: 'workflow',
          state: { status: 'running', input: { code: 'export const meta = { title: "Audit 12 marketing pages" };' }, title: 'Audit 12 marketing pages', metadata, time: { start: now - 120_000 } },
        },
      ],
    },
  ];
  return { messages: toRecords(rows, target) };
}
