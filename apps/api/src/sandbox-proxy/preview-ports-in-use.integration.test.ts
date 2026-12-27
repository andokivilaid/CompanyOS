/**
 * The preview ports people opened, shared by every API replica through
 * PostgreSQL (sandbox-proxy/preview-ports-in-use.ts): what the self-host
 * on-demand TLS gate reads, and the caps on new ports per sandbox and per
 * account that owns it.
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { previewPortOpens, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';

const { db } = await import('../shared/db');
const { listOpenedPreviewPorts, notePreviewPortInUse, NEW_PREVIEW_PORTS_PER_WEEK } = await import('./preview-ports-in-use');

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const ACCOUNT_A = '00000000-0000-4000-a000-0000000e0a01';
const ACCOUNT_B = '00000000-0000-4000-a000-0000000e0b01';
const PROJECT = '00000000-0000-4000-a000-0000000e0f01';

/** Account A owns sandboxes sbx_a0…sbx_a11, account B owns sbx_b0. */
beforeAll(async () => {
  const rows = [
    ...Array.from({ length: 12 }, (_, i) => ({ externalId: `sbx_a${i}`, accountId: ACCOUNT_A })),
    { externalId: 'sbx_b0', accountId: ACCOUNT_B },
  ].map((row, i) => ({
    ...row,
    projectId: PROJECT,
    sandboxId: `00000000-0000-4000-a000-0000000e1${String(i).padStart(3, '0')}`,
    sessionId: `preview-ports-${row.externalId}`,
    status: 'active' as const,
  }));
  await db.insert(sessionSandboxes).values(rows).onConflictDoNothing();
});

beforeEach(async () => {
  await db.delete(previewPortOpens);
});

const note = (externalId: string, port: number, opener: string, now: Date) =>
  notePreviewPortInUse({ sandboxLabel: externalId.replace('_', '-'), externalId, port, opener }, now);

describe('opened preview ports, shared by every replica', () => {
  test('an opened port is in the list every replica reads, with its account, for 90 days after its last open', async () => {
    expect(await note('sbx_a0', 5173, 'user:member-1', at(0))).toBe(true);
    expect(await listOpenedPreviewPorts(at(89))).toContainEqual(['sbx-a0:5173', ACCOUNT_A]);
    expect((await listOpenedPreviewPorts(at(90))).map(([key]) => key)).not.toContain('sbx-a0:5173');
  });

  test('one sandbox adds at most 8 new ports in 7 days; reopening a port is free', async () => {
    expect(NEW_PREVIEW_PORTS_PER_WEEK).toBe(8);
    for (let port = 3000; port < 3008; port++) expect(await note('sbx_a0', port, `user:member-${port}`, at(0))).toBe(true);
    expect(await note('sbx_a0', 3008, 'user:member-new', at(6))).toBe(false);
    expect((await listOpenedPreviewPorts(at(6))).map(([key]) => key)).not.toContain('sbx-a0:3008');
    expect(await note('sbx_a0', 3000, 'user:member-3000', at(6))).toBe(true);
    expect(await note('sbx_a0', 3008, 'user:member-new', at(7))).toBe(true);
  });

  test("the cap is the owning account's, whoever opens: a login, an account key and a share count together", async () => {
    const openers = ['user:member-1', 'user:key-account-a', `account:${ACCOUNT_A}`];
    // Port 3100: each test uses its own ports, because a process skips rewriting a port it wrote within a day.
    for (let i = 0; i < 8; i++) expect(await note(`sbx_a${i}`, 3100, openers[i % 3]!, at(0))).toBe(true);
    for (const opener of openers) expect(await note('sbx_a8', 3100, opener, at(0))).toBe(false);
    // Another account has its own allowance.
    expect(await note('sbx_b0', 3100, 'user:member-1', at(0))).toBe(true);
  });

  test('opens sent at once never pass the cap', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => note(`sbx_a${i}`, 4000, `user:member-${i}`, at(0))));
    expect(answers.filter(Boolean)).toHaveLength(8);
    expect(await db.select().from(previewPortOpens).where(eq(previewPortOpens.accountId, ACCOUNT_A))).toHaveLength(8);
  });

  test('a sandbox nobody knows notes nothing', async () => {
    expect(await note('sbx_unknown', 3000, 'user:member-1', at(0))).toBe(false);
    expect(await db.select().from(previewPortOpens)).toHaveLength(0);
  });

  test('a port reopened within a day costs no write', async () => {
    await note('sbx_b0', 8080, 'user:member-1', at(0));
    await note('sbx_b0', 8080, 'user:member-1', new Date(at(0).getTime() + 60 * 60 * 1000));
    const [row] = await db.select().from(previewPortOpens).where(eq(previewPortOpens.sandboxLabel, 'sbx-b0'));
    expect(row!.lastOpenedAt.toISOString()).toBe(at(0).toISOString());
    await note('sbx_b0', 8080, 'user:member-1', at(2));
    const [later] = await db.select().from(previewPortOpens).where(eq(previewPortOpens.sandboxLabel, 'sbx-b0'));
    expect(later!.lastOpenedAt.toISOString()).toBe(at(2).toISOString());
  });
});
