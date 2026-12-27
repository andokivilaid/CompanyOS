/**
 * Reads over the session log (P4.2). Postgres only: nothing here reaches a box.
 *
 * `readSessionLogPage` serves `GET .../log` (`SessionLogPage`, `@kortix/api-contract/session-log`).
 *
 * The v1 transcript reads (`toV1` of the log in the v1 window shape: `GET …/transcript`, the open
 * bundle's v1 window) were removed by session-log plan P8.3. `withKeptToolInputs` still runs
 * `toV1` on one message of a `fromV1` thread, to serve an old backfilled tool call with the input
 * the v1 mirror kept.
 *
 * `readSessionLogPage` answers `'unknown_thread'` for a `thread` the session does not have.
 */
import {
  toV1,
  ModelRefSchema,
  type SessionLog,
  type SessionLogBlock,
  type SessionLogMessage,
  type SessionLogPage,
} from '@kortix/api-contract/session-log';
import { KORTIX_TRANSCRIPT_SCHEMA } from '@kortix/api-contract/transcript';
import { sessionLogMessages, sessionLogs, sessionLogThreads } from '@kortix/db';
import { inArray, sql } from 'drizzle-orm';
import { config } from '../config';
import { ByteLru } from '../shared/byte-lru';
import { encodedDocument, encodedDocumentSize, type EncodedDocument } from '../shared/encoded-document';
import { db } from '../shared/db';
import { restoreStrippedToolParts } from './lib/stripped-tool-parts';

type J = Record<string, unknown>;

const v1Ext = (record: J) =>
  Object.values((record.ext ?? {}) as Record<string, { version?: string; native_id?: string; data?: J }>).find(
    (e) => e?.version === KORTIX_TRANSCRIPT_SCHEMA,
  );
type PageInput = { sessionId: string; threadId: string | null; beforeSeq: number | null; limit: number };

/**
 * The rows a page is made of: every thread, the thread asked for, and the window's keys with one row
 * more, which answers `has_more`. `version` is the transaction that wrote the row (`xmin`). `records`:
 * with the payload sizes and thread records a page needs; without, no payload is opened.
 */
const pageRows = ({ sessionId, threadId, beforeSeq, limit }: PageInput, records: boolean) => sql`
    threads as materialized (
      select thread_id, parent_thread_id, created_at, xmin::text as version ${records ? sql`, record` : sql``} from ${sessionLogThreads} where session_id = ${sessionId}
    ), target as materialized (
      select coalesce(${threadId}::text,
        (select thread_id from threads order by parent_thread_id is not null, created_at, thread_id limit 1),
        -- Journal messages may arrive before the first thread upsert.
        (select thread_id from ${sessionLogMessages} where session_id = ${sessionId} order by seq limit 1)
      ) as thread_id
    ), probe as materialized (
      select message_id, seq, xmin::text as version ${records ? sql`, pg_column_size(record) as bytes` : sql``} from ${sessionLogMessages}
      where session_id = ${sessionId} and thread_id = (select thread_id from target) and deleted_at is null
        ${beforeSeq === null ? sql`` : sql`and seq < ${beforeSeq}`}
      order by seq desc limit ${limit + 1}
    )`;

/** Changes when any row of {@link pageRows} or the log row (`l`) does, whatever wrote it. */
const pageVersion = sql`md5(concat_ws('|', l.xmin::text, target.thread_id,
      (select string_agg(thread_id || ':' || version, ',' order by thread_id) from threads),
      (select string_agg(message_id || ':' || version, ',' order by seq desc) from probe)))`;

/** One statement gives the log, thread choice and bounded window one MVCC snapshot.
 * Probe only sizes and keys; fetch payloads only for kept rows (none for a pointer).
 * The extra row answers has_more even when the byte budget cuts the page short. */
async function readVersionedPage(input: PageInput): Promise<{ page: SessionLogPage; version: string } | 'unknown_thread' | null> {
  const { sessionId, threadId, limit } = input;
  const [row] = await db.execute<{
    session: SessionLogPage['session']; generation: number;
    threads: { id: string; record: SessionLogPage['threads'][number] }[];
    thread_id: string | null; messages: SessionLogMessage[]; has_more: boolean; version: string;
  }>(sql`
    with ${pageRows(input, true)}, sized as materialized (
      select message_id, seq, row_number() over w as pos, sum(bytes) over w as total
      from probe window w as (order by seq desc)
    ), kept as materialized (
      select message_id, seq from sized where pos <= ${limit} and (pos = 1 or total <= ${config.SESSION_LOG_PAGE_MAX_BYTES})
    )
    select l.record as session, l.generation, target.thread_id,
      coalesce((select json_agg(json_build_object('id', thread_id, 'record', record) order by created_at, thread_id) from threads), '[]') as threads,
      coalesce((select json_agg(m.record order by k.seq) from kept k join ${sessionLogMessages} m
        on m.session_id = ${sessionId} and m.message_id = k.message_id), '[]') as messages,
      (select count(*) from sized) > (select count(*) from kept) as has_more,
      ${pageVersion} as version
    from ${sessionLogs} l cross join target where l.session_id = ${sessionId}
  `);
  if (!row) return null;
  const { version, ...page } = row;
  const thread = page.threads.find((t) => t.id === page.thread_id);
  if (threadId !== null && !thread) return 'unknown_thread';
  return {
    version,
    page: {
      ...page,
      threads: page.threads.map((t) => t.record),
      messages: page.messages.map((message) => withKeptToolInputs(page.session, thread?.record, message)),
    },
  };
}

export async function readSessionLogPage(input: PageInput): Promise<SessionLogPage | 'unknown_thread' | null> {
  const read = await readVersionedPage(input);
  return read && read !== 'unknown_thread' ? read.page : read;
}

/** The {@link pageVersion} of a page now, null without a log. It opens no payload: under 1 ms. */
async function pageVersionNow(input: PageInput): Promise<string | null> {
  const [row] = await db.execute<{ version: string }>(sql`
    with ${pageRows(input, false)}
    select ${pageVersion} as version from ${sessionLogs} l cross join target where l.session_id = ${input.sessionId}
  `);
  return row?.version ?? null;
}

// replica-local, never stale: a document is served only when the rows it was made of are the rows of now.
const pageDocuments = new ByteLru<{ version: string; document: EncodedDocument }>(64 * 1024 * 1024);

/**
 * A page as the document `render` makes of it, compressed once. A client that polls a log gets the same page most of the
 * time (prod, 24 h to 2026-12-23: one CLI read one log 42,294 times, about 0.6 s each), so a page made
 * before is checked against its rows and served again. The first read of a page costs no extra statement.
 * `variant` names the render. The caller has checked that the reader may read the session.
 */
export async function readSessionLogPageDocument(
  input: PageInput,
  variant: string,
  render: (page: SessionLogPage) => unknown,
): Promise<EncodedDocument | 'unknown_thread' | null> {
  const key = JSON.stringify([input.sessionId, input.threadId, input.beforeSeq, input.limit, variant]);
  const made = pageDocuments.get(key);
  if (made && made.version === (await pageVersionNow(input))) return made.document;
  const read = await readVersionedPage(input);
  if (!read || read === 'unknown_thread') return read;
  const document = encodedDocument(render(read.page));
  pageDocuments.set(key, { version: read.version, document }, encodedDocumentSize(document));
  return document;
}

type ToolCall = Extract<SessionLogBlock, { type: 'tool_call' }>;
const stripped = (b: SessionLogBlock): b is ToolCall =>
  b.type === 'tool_call' && (b.input === null || b.input === undefined) && (b.status === 'complete' || b.status === 'error');

/**
 * A tool call the old v1 mirror stripped (no input, no output: a row saved before 2026-09-28 and
 * backfilled into the log) is served with what it kept, as the v1 window serves it
 * (`restoreStrippedToolParts`). The block gets the proven input, and a command its output. Its v1
 * residual becomes the restored part, so `toV1` of the page (the SDK's v1 view) gives the row the
 * v1 window gives. Storage is unchanged. A message of a thread without the v1 ext passes as is.
 */
export function withKeptToolInputs(session: J, thread: J | undefined, message: SessionLogMessage): SessionLogMessage {
  if (!thread || !v1Ext(thread) || !message.blocks?.some(stripped)) return message;
  const parts = new Map(
    toV1({ ...session, threads: [{ ...thread, messages: [message] }] } as unknown as SessionLog)
      .rows.flatMap((row) => row.parts as unknown as J[])
      .map((part) => [part.id, part]),
  );
  return {
    ...message,
    blocks: message.blocks.map((b) => {
      const part = stripped(b) ? parts.get(b.id) : undefined;
      if (!part) return b;
      const [restored] = restoreStrippedToolParts([part]);
      if (restored === part) return b;
      const state = restored!.state as J;
      const call = b as ToolCall;
      const output = typeof state.output === 'string' && call.result && !call.result.content.some((c) => c.type === 'text') ? state.output : null;
      const key = Object.keys(call.ext ?? {}).find((k) => call.ext![k]!.version === KORTIX_TRANSCRIPT_SCHEMA);
      return {
        ...call,
        input: state.input,
        ...(output !== null && { result: { ...call.result!, content: [{ type: 'text' as const, text: output }, ...call.result!.content] } }),
        ...(key && { ext: { ...call.ext, [key]: { ...call.ext![key]!, data: { set: restored } } } }),
      };
    }),
  };
}

/** Bounded inventory read: no sandbox wake and no per-session log requests. */
export async function readSessionConversationModels(sessionIds: string[]): Promise<Map<string, string>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db.select({
    sessionId: sessionLogs.sessionId,
    model: sql<unknown>`${sessionLogs.record}->'selection'->'model'`,
  }).from(sessionLogs).where(inArray(sessionLogs.sessionId, sessionIds));
  const models = new Map<string, string>();
  for (const row of rows) {
    const parsed = ModelRefSchema.safeParse(row.model);
    if (parsed.success && parsed.data.provider.trim() && parsed.data.model.trim()) {
      models.set(row.sessionId, `${parsed.data.provider}/${parsed.data.model}`);
    }
  }
  return models;
}
