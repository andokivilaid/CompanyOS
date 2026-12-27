import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { accountMembers, workspaceEventKeys, workspaceEvents, workspaceEventUsage } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../app';
import * as eventLog from '../events/log';
import { TAILS_PER_PERSON, takeTailSlot } from '../projects/routes/events';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { onWorkspaceEvent, startConfigBaseMoveBroadcast, stopConfigBaseMoveBroadcast } from '../shared/pg-broadcast';
import { withTimeout } from '../shared/with-timeout';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let project: SeededProject;
let token: string;
const userId = crypto.randomUUID();
const type = 'fixture.event.recorded';

beforeAll(async () => {
  localTestDatabaseUrl();
  project = await seedProject('synthetic-event-tail');
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  token = (await createAccountToken({ accountId: project.account_id, userId, name: 'synthetic event-tail owner' })).secretKey;
  expect(await startConfigBaseMoveBroadcast()).toBe(true);
});

afterAll(async () => {
  await stopConfigBaseMoveBroadcast();
  if (!project) return;
  for (const table of [workspaceEventKeys, workspaceEventUsage, workspaceEvents]) {
    await db.delete(table).where(eq(table.projectId, project.project_id));
  }
  await db.execute(sql`delete from kortix.account_tokens where account_id=${project.account_id}`);
  await removeSeeded([project]);
  await db.execute(sql`delete from auth.users where id=${userId}::uuid`);
});

test('a commit after the empty page snapshot wakes the workspace event stream', async () => {
  const after = await eventLog.headCursor();
  const path = `/v1/workspaces/${project.project_id}/events`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const pageRead = Promise.withResolvers<void>();
  const allowWrite = Promise.withResolvers<void>();
  const notified = Promise.withResolvers<void>();
  const listEvents = eventLog.listEvents;
  const probe = spyOn(eventLog, 'listEvents').mockImplementationOnce(async (...args) => {
    const page = await listEvents(...args);
    expect(page).toEqual([]);
    pageRead.resolve();
    // The true DB snapshot has returned. Suspend only its handoff to the stream.
    await allowWrite.promise;
    return page;
  });
  const off = onWorkspaceEvent((projectId) => {
    if (projectId === project.project_id) notified.resolve();
  });
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await app.request(`${path}/stream?after=${after}&type=${type}`, { headers, signal: abort.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    reader = response.body?.getReader();
    if (!reader) throw new Error('The tail returned no stream');
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe(`: tail after ${after}\n\n`);
    await withTimeout(pageRead.promise, 2_000, 'stream first page');

    const data = { marker: 'committed during the read' };
    const emit = await app.request(path, { method: 'POST', headers, body: JSON.stringify({ type, data }) });
    expect(emit.status).toBe(201);
    const { events: [emitted] } = await emit.json();
    await withTimeout(notified.promise, 2_000, 'committed workspace NOTIFY');
    // An older transaction can hold the read horizon after NOTIFY. Wait for
    // the real event to become readable before releasing the first page.
    const query = { after, types: [type] };
    let [persisted] = await listEvents(project.project_id, query);
    for (const deadline = Date.now() + 10_000; !persisted && Date.now() < deadline;) {
      await Bun.sleep(25);
      [persisted] = await listEvents(project.project_id, query);
    }
    if (!persisted) throw new Error('The committed event did not reach the read horizon');
    expect(persisted.id).toBe(emitted.id);
    allowWrite.resolve();
    const frame = decoder.decode((await withTimeout(reader.read(), 2_000, 'event before the fallback poll')).value);
    expect(frame).toStartWith(`id: ${persisted.cursor}\ndata: `);
    const { audience: _audience, ...event } = persisted;
    expect(JSON.parse(frame.split('\n')[1]?.slice(6) ?? '')).toStrictEqual({ ...event, handled: 'ignored', handlers: 0 });
  } finally {
    allowWrite.resolve();
    off();
    abort.abort();
    await reader?.cancel();
    probe.mockRestore();
  }
  const slots = Array.from({ length: TAILS_PER_PERSON }, () => takeTailSlot(project.project_id, userId));
  for (const release of slots) release?.();
  expect(slots.every(Boolean)).toBe(true);
});
