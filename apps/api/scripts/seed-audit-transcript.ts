#!/usr/bin/env bun
/**
 * Seeds the UI audit transcript into one existing session's log, so the real
 * session page renders every transcript state without an agent run.
 *
 *   cd apps/api && dotenvx run --ignore=MISSING_ENV_FILE -f .env.local -f .env -- \
 *     bun scripts/seed-audit-transcript.ts <session_id> [--remove]
 *
 * Two halves, newest last:
 * - `buildAuditTranscript` (`@kortix/shared/session-fixture`): v1 rows, written
 *   the way a box's journal does (`fromV1`, then `ingestSessionLogJournal`).
 * - `buildPiAuditSection`: `kortix.session/2` records exactly as pi writes them
 *   (Kortix workflow runs, sub-agents, pi tool cards), plus every session they
 *   start: workflow runners, workflow agents and sub-agents, each a project
 *   session row (`parent_session_id` set) with its own log and an ended turn,
 *   so their cards, notice rows and side panels open real sessions.
 *
 * The audit rows go after the messages the session already has: their seq stays,
 * the audit rows take the seqs above every seq the thread has used. The index turn
 * stays last. Audit rows an earlier seed wrote and this build no longer has are
 * tombstoned. The batch takes the next log generation, which fences a running box:
 * its live page reads as stale and its journal cannot write over the audit rows.
 * Re-running replaces the audit rows (same ids, newer revs) and updates the same
 * child sessions. `--remove` tombstones the audit rows and deletes the child
 * sessions. The rows are also written to `output/session-audit-transcript.json`
 * (gitignored) for reading.
 *
 * Local only: it refuses a DATABASE_URL that is not on localhost.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fromV1, SessionLogJournalRequestSchema, type SessionLogMessage, type V1Row } from '@kortix/api-contract/session-log';
import { AUDIT_INDEX_PROMPT, buildAuditTranscript, buildPiAuditSection, type PiAuditChild } from '@kortix/shared/session-fixture';
import { projectSessions, sessionLogMessages, sessionLogs, sessionLogThreads, sessionTurns } from '@kortix/db';
import { and, eq, inArray, like } from 'drizzle-orm';
import { config } from '../src/config';

const [sessionId, flag] = process.argv.slice(2);
if (!sessionId) throw new Error('usage: seed-audit-transcript.ts <session_id> [--remove]');
const host = new URL(config.DATABASE_URL).hostname;
if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error(`Refusing a non-local database (${host})`);
// The database modules load only after the host check, so nothing can open a
// connection to a non-local database first.
const { db } = await import('../src/shared/db');
const { ingestSessionLogJournal } = await import('../src/projects/session-log-ingest');

const [session] = await db
  .select({
    projectId: projectSessions.projectId,
    accountId: projectSessions.accountId,
    root: projectSessions.runtimeSessionId,
    sandboxProvider: projectSessions.sandboxProvider,
    createdBy: projectSessions.createdBy,
    initiatorId: projectSessions.initiatorId,
    visibility: projectSessions.visibility,
  })
  .from(projectSessions)
  .where(eq(projectSessions.sessionId, sessionId))
  .limit(1);
if (!session) throw new Error(`No session ${sessionId}`);
const root = session.root ?? `ses_${sessionId.replaceAll('-', '')}`;
const scope = { sessionId, projectId: session.projectId, accountId: session.accountId };
/** The child sessions this seed owns: `isPiAuditChildId` in `pi-audit.ts`. */
const childPattern = `${sessionId.replaceAll('-', '').slice(0, 8)}-a0d1-4000-8000-%`;

const rows = buildAuditTranscript(root);
const { threads, ...log } = fromV1({ session_id: sessionId, root_id: root, rows: rows as unknown as V1Row[] }, { harness: 'opencode' });
const opencode = { harness: 'opencode', harness_version: '1.18.23', adapter_version: '1.0.0' };

// The root thread: the v1 audit turns, then the pi section, then the index turn last.
const v1Root = threads.find((t) => t.thread_id === root)?.messages ?? [];
const indexAt = v1Root.findIndex((m) => m.role === 'user' && m.blocks.some((b) => b.type === 'text' && b.text === AUDIT_INDEX_PROMPT));
if (indexAt < 0) throw new Error('The audit transcript has no index turn');
const body = v1Root.slice(0, indexAt).map((m) => ({ ...m, producer: opencode }));
const lastBodyMs = Math.max(...body.map((m) => Date.parse(m.created_at)));
const pi = buildPiAuditSection({ rootSessionId: sessionId, rootThreadId: root, t0: lastBodyMs + 10 * 60_000 });
const piRoot = pi.root as unknown as SessionLogMessage[];
const piEndMs = Date.parse(piRoot.at(-1)!.created_at);
// The index keeps its place in time too: after everything above it.
const index = v1Root.slice(indexAt).map((m, i) => {
  const shift = (at: string | null) => (at ? new Date(piEndMs + 120_000 + i * 2_000 + (Date.parse(at) - Date.parse(v1Root[indexAt]!.created_at))).toISOString() : at);
  return { ...m, producer: opencode, created_at: shift(m.created_at)!, completed_at: shift(m.completed_at) };
});
const rootMessages = [...body, ...piRoot, ...index];
const childThreadMessages = threads.filter((t) => t.thread_id !== root).flatMap((t) => t.messages.map((m) => ({ ...m, producer: opencode })));
const auditIds = [...rootMessages, ...childThreadMessages].map((m) => m.message_id);

const [stored] = await db.select({ generation: sessionLogs.generation }).from(sessionLogs).where(eq(sessionLogs.sessionId, sessionId)).limit(1);
// One generation above the stored log: a running box's page (`?live=1`) is then `stale_generation`,
// so the API serves this stored log, and the box's own journal batches answer 409 and write nothing.
const generation = (stored?.generation ?? 0) + 1;
const rev = Date.now() * 1000;

if (flag === '--remove') {
  const outcome = await ingestSessionLogJournal(scope, {
    generation,
    puts: [],
    tombstones: auditIds.map((message_id, i) => ({ message_id, rev: rev + i })),
    threads: [],
  });
  const children = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(like(projectSessions.sessionId, childPattern));
  const ids = children.map((c) => c.id);
  if (ids.length > 0) {
    await db.delete(sessionTurns).where(inArray(sessionTurns.sessionId, ids));
    await db.delete(sessionLogMessages).where(inArray(sessionLogMessages.sessionId, ids));
    await db.delete(sessionLogThreads).where(inArray(sessionLogThreads.sessionId, ids));
    await db.delete(sessionLogs).where(inArray(sessionLogs.sessionId, ids));
    await db.delete(projectSessions).where(inArray(projectSessions.sessionId, ids));
  }
  console.log(`removed: HTTP ${outcome.status}, ${ids.length} child sessions deleted`, JSON.stringify(outcome.body).slice(0, 200));
  process.exit(outcome.status === 200 ? 0 : 1);
}

// Audit rows carry these id suffixes (`audit.ts`, the parity fixture, `pi-audit.ts`). Every other message is the session's own.
const isAuditId = (id: string) => /(AuditLab|FixtureParity)$/.test(id);
const rowsHeld = await db
  .select({ id: sessionLogMessages.messageId, thread: sessionLogMessages.threadId, seq: sessionLogMessages.seq, deletedAt: sessionLogMessages.deletedAt })
  .from(sessionLogMessages)
  .where(eq(sessionLogMessages.sessionId, sessionId));
const live = rowsHeld.filter((m) => m.deletedAt === null);
// Audit seqs start above every seq the root thread ever used (tombstones and the last seed included):
// `seq` is unique per thread, and the batch moves rows while the old ones still hold their seqs.
// The session's own messages keep their seqs, below these.
const offset = Math.max(0, ...rowsHeld.filter((m) => m.thread === root).map((m) => m.seq));
// Audit rows of an earlier seed this build no longer has (ids move when turns are added).
const current = new Set(auditIds);
const stale = live.filter((m) => isAuditId(m.id) && !current.has(m.id)).map((m) => m.id);
const puts = [
  ...rootMessages.map((message, i) => ({ message: { ...message, seq: offset + i + 1 } })),
  ...childThreadMessages.map((message) => ({ message })),
].map((put, i) => ({ rev: rev + i, ...put }));
// The root thread exists already (the session's own runtime); only the sub-agent threads are new.
const childThreads = threads.filter((t) => t.thread_id !== root).map(({ messages: _messages, ...head }) => head);

const tombstones = stale.map((message_id, i) => ({ message_id, rev: rev - stale.length - 1 + i }));
const request = SessionLogJournalRequestSchema.parse({ generation, puts, tombstones, threads: childThreads });
const outcome = await ingestSessionLogJournal(scope, request);
console.log(
  `session ${sessionId}: ${puts.length} messages (${piRoot.length} pi) in ${threads.length} threads (root seq from ${offset + 1}), ${stale.length} stale removed, generation ${generation}: HTTP ${outcome.status}`,
);
if (outcome.status !== 200) {
  console.log(JSON.stringify(outcome.body).slice(0, 600));
  process.exit(1);
}

// ─── The sessions the pi section starts ─────────────────────────────────────

const PRODUCER_VERSION = '1.4.0';

async function seedChild(child: PiAuditChild): Promise<number> {
  const isRunner = child.name.endsWith('(workflow)');
  const metadata: Record<string, unknown> = {
    model: 'kortix/codex/gpt-6.1-sol',
    source: 'agent',
    custom_name: child.name,
    ...(child.handle ? { agent_handle: child.handle } : {}),
    model_source: 'explicit',
    sandbox_slug: 'mykortix',
    notify_parent: true,
    initial_prompt: child.prompt,
    ...(child.ended === 'completed' ? { result_excerpt: child.excerpt } : {}),
    spawned_by_session: child.parentSessionId,
    workspace_mode: 'branch',
    audit_v2: { actor_type: 'agent', delegation_depth: isRunner ? 1 : 2, initiator_actor_id: child.parentSessionId, authoritative_source: 'agent', initiator_actor_type: 'agent' },
    // Written by this seed: `--remove` deletes it.
    audit_fixture: true,
  };
  const row = {
    accountId: session!.accountId,
    projectId: session!.projectId,
    branchName: child.sessionId,
    baseRef: 'main',
    sandboxProvider: session!.sandboxProvider,
    sandboxId: null,
    sandboxUrl: null,
    runtimeSessionId: child.threadId,
    agentName: child.agent,
    status: child.status,
    error: child.status === 'failed' ? child.excerpt.split('\n')[0]!.slice(0, 200) : null,
    metadata,
    createdBy: session!.createdBy,
    visibility: session!.visibility,
    origin: 'user' as const,
    parentSessionId: child.parentSessionId,
    initiatorType: 'member' as const,
    initiatorId: session!.initiatorId,
    createdAt: new Date(child.createdAt),
    updatedAt: new Date(child.endedAt),
  };
  await db.insert(projectSessions).values({ sessionId: child.sessionId, ...row }).onConflictDoUpdate({ target: projectSessions.sessionId, set: row });

  // Its last turn, ended: the session board reads its state from it (completed, failed, or stopped by the person).
  const lastUser = [...child.messages].reverse().find((m) => m.role === 'user');
  const turn = {
    sessionId: child.sessionId,
    sandboxId: child.sessionId,
    projectId: session!.projectId,
    accountId: session!.accountId,
    runtimeSessionId: child.threadId,
    messageId: lastUser?.message_id ?? null,
    state: 'ended',
    endReason: child.ended === 'completed' ? 'completed' : 'failed',
    endError:
      child.ended === 'stopped'
        ? { name: 'UserStop', message: null }
        : child.ended === 'failed'
          ? { name: 'RuntimeTurnFailed', message: child.excerpt.split('\n')[0]!.slice(0, 200) }
          : null,
    startedAt: new Date(child.createdAt),
    acceptedAt: new Date(child.createdAt),
    endedAt: new Date(child.endedAt),
    updatedAt: new Date(child.endedAt),
  };
  await db.insert(sessionTurns).values({ turnToken: `audit-${child.sessionId}`, ...turn }).onConflictDoUpdate({ target: sessionTurns.turnToken, set: turn });

  // Its log, as its own journal would write it.
  const [held] = await db.select({ generation: sessionLogs.generation }).from(sessionLogs).where(eq(sessionLogs.sessionId, child.sessionId)).limit(1);
  const childGeneration = Math.max(1, held?.generation ?? 1);
  const heldIds = await db
    .select({ id: sessionLogMessages.messageId })
    .from(sessionLogMessages)
    .where(and(eq(sessionLogMessages.sessionId, child.sessionId), eq(sessionLogMessages.threadId, child.threadId)));
  const keep = new Set(child.messages.map((m) => m.message_id));
  const childRev = Date.now() * 1000;
  const childRequest = SessionLogJournalRequestSchema.parse({
    generation: childGeneration,
    session: {
      v: 1,
      schema: 'kortix.session/2',
      session_id: child.sessionId,
      title: child.name,
      created_at: child.createdAt,
      restore_grade: 'native',
      harness: { current: 'pi', history: [{ harness: 'pi', version: PRODUCER_VERSION, from_seq: 1, at: child.createdAt }] },
      selection: { agent: child.agent, model: { model: 'codex/gpt-6.1-sol', provider: 'kortix' } },
      todos: [],
      pending: { questions: [], permissions: [] },
    },
    threads: [{
      v: 1,
      schema: 'kortix.session/2',
      thread_id: child.threadId,
      parent_thread_id: null,
      spawned_by: null,
      agent: child.agent,
      title: child.name,
      created_at: child.createdAt,
      ext: { pi: { version: PRODUCER_VERSION, data: { cwd: '/workspace', header_version: 3 } } },
    }],
    puts: child.messages.map((message, i) => ({ rev: childRev + i, message })),
    tombstones: heldIds.filter((m) => !keep.has(m.id)).map((m, i) => ({ message_id: m.id, rev: childRev - 1_000 + i })),
  });
  const result = await ingestSessionLogJournal({ sessionId: child.sessionId, projectId: session!.projectId, accountId: session!.accountId }, childRequest);
  if (result.status !== 200) throw new Error(`child ${child.sessionId}: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`);
  return child.messages.length;
}

let childMessages = 0;
for (const child of pi.children) childMessages += await seedChild(child);
// Children an earlier seed made that this build no longer has.
const ownChildren = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(like(projectSessions.sessionId, childPattern));
const wanted = new Set(pi.children.map((c) => c.sessionId));
const orphans = ownChildren.map((c) => c.id).filter((id) => !wanted.has(id));
if (orphans.length > 0) {
  await db.delete(sessionTurns).where(inArray(sessionTurns.sessionId, orphans));
  await db.delete(sessionLogMessages).where(inArray(sessionLogMessages.sessionId, orphans));
  await db.delete(sessionLogThreads).where(inArray(sessionLogThreads.sessionId, orphans));
  await db.delete(sessionLogs).where(inArray(sessionLogs.sessionId, orphans));
  await db.delete(projectSessions).where(inArray(projectSessions.sessionId, orphans));
}
console.log(`child sessions: ${pi.children.length} (${childMessages} messages), ${orphans.length} orphans deleted`);

const out = resolve(import.meta.dir, '../../../output/session-audit-transcript.json');
mkdirSync(resolve(out, '..'), { recursive: true });
writeFileSync(out, JSON.stringify({ session_id: sessionId, root_id: root, v1_rows: rows, session_log: { ...log, threads }, pi_section: pi }, null, 2));
console.log(`json: ${out}`);
process.exit(0);
