// Managed email billing against a real PostgreSQL: each managed inbox's rent
// and each email charged through the real wallet into credit_ledger, once, at
// Resend's price. Nothing external is called.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { connectorConnections, connectors, creditAccounts, creditLedger } from '@kortix/db';
import { and, asc, eq, sql } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_email_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_email_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'email-billing-test',
  PLATINUM_API_URL: 'http://127.0.0.1:1',
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { chargeReceivedInboxEmail, chargeSentInboxEmail, emailInboxSpendRefusal, reconcileManagedInboxEmails, runEmailInboxRentSweep, startEmailInboxRent } =
  await import('./billing');

// A fake Resend: `GET <path>` → JSON body, anything else 404. Only Resend is faked.
const realFetch = globalThis.fetch;
function fakeResend(routes: Record<string, unknown>): void {
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    const body = routes[`${u.pathname}${u.searchParams.has('after') ? `?after=${u.searchParams.get('after')}` : ''}`];
    return new Response(JSON.stringify(body ?? { message: 'not found' }), { status: body === undefined ? 404 : 200 });
  }) as typeof fetch;
}

const DAY = 24 * 60 * 60 * 1000;
const seeded: Array<{ account_id: string; project_id: string }> = [];
let projectId: string;
let accountId: string;
let connectorId: string;

async function emailDebits() {
  return db
    .select({ amount: creditLedger.amount, key: creditLedger.idempotencyKey, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), sql`${creditLedger.description} like 'Email%'`))
    .orderBy(asc(creditLedger.createdAt));
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, accountId));
  return Number(row?.balance ?? NaN);
}

async function inbox(managed: boolean, metadata: Record<string, unknown> = {}): Promise<string> {
  const [row] = await db
    .insert(connectorConnections)
    .values({
      accountId,
      projectId,
      connectorId,
      label: `inbox-${crypto.randomUUID().slice(0, 6)}`,
      status: 'active',
      metadata: { inbox_id: `inb-${crypto.randomUUID()}`, email: 'agent.dev@kortixmail.com', managed, ...metadata },
    })
    .returning({ connectionId: connectorConnections.connectionId });
  return row!.connectionId;
}

async function rentOf(connectionId: string) {
  const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
  return (row?.metadata as { rent?: { period: number; next_at: string } }).rent ?? null;
}

beforeEach(async () => {
  if (!confirmed) return;
  const project = await fixtures.seedProject(`email-billing-${crypto.randomUUID().slice(0, 6)}`);
  seeded.push(project);
  projectId = project.project_id;
  accountId = project.account_id;
  await db.insert(creditAccounts).values({ accountId, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  const [connector] = await db
    .insert(connectors)
    .values({ accountId, projectId, slug: 'kortix_email', name: 'Email', providerType: 'channel' })
    .returning({ connectorId: connectors.connectorId });
  connectorId = connector!.connectorId;
});

afterAll(async () => {
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('a managed email inbox is charged at Resend price', () => {
  test('rent: $1 at creation, then $1 at each 30-day anniversary, never twice for one period', async () => {
    const created = new Date('2026-12-05T12:00:00Z');
    const connectionId = await inbox(true);
    await startEmailInboxRent({ projectId, connectionId, email: 'agent.dev@kortixmail.com' }, created);
    expect(await rentOf(connectionId)).toEqual({ period: 1, next_at: new Date(created.getTime() + 30 * DAY).toISOString() });

    // Day 29: not due.
    await runEmailInboxRentSweep(new Date(created.getTime() + 29 * DAY));
    // Day 30: period 1, then a second sweep the same minute takes nothing more.
    const due = new Date(created.getTime() + 30 * DAY);
    expect(await runEmailInboxRentSweep(due)).toEqual({ rents: 1 });
    expect(await runEmailInboxRentSweep(due)).toEqual({ rents: 0 });

    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`email:rent:${connectionId}:0`, 1, 'Email inbox agent.dev@kortixmail.com, 30 days'],
      [`email:rent:${connectionId}:1`, 1, 'Email inbox agent.dev@kortixmail.com, 30 days'],
    ]);
    expect(await balance()).toBeCloseTo(8, 6);
    expect(await rentOf(connectionId)).toEqual({ period: 2, next_at: new Date(created.getTime() + 60 * DAY).toISOString() });
  });

  test('an inbox made before billing gets its first period on the next sweep; an own-key inbox is never charged', async () => {
    const managed = await inbox(true);
    await inbox(false);
    expect(await runEmailInboxRentSweep(new Date())).toEqual({ rents: 1 });
    expect((await emailDebits()).map((d) => d.key)).toEqual([`email:rent:${managed}:0`]);
  });

  test('a received email costs one email, once: a webhook retry of the same email takes nothing more', async () => {
    await chargeReceivedInboxEmail({ projectId, inboxId: 'inb-1', emailId: `eml-in-${projectId}` });
    await chargeReceivedInboxEmail({ projectId, inboxId: 'inb-1', emailId: `eml-in-${projectId}` });

    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`email:message:eml-in-${projectId}`, 0.0009, 'Email: received'],
    ]);
    expect(await balance()).toBeCloseTo(10 - 0.0009, 6);
  });

  test('a sent email costs one email per distinct recipient (to, cc, bcc), read from the inbox thread at Resend', async () => {
    fakeResend({
      [`/inboxes/inb-1/threads/thr-1/emails/eml-out-${projectId}`]: {
        id: `eml-out-${projectId}`,
        direction: 'outbound',
        from: 'Agent <agent.dev@kortixmail.com>',
        to: ['a@example.test', 'Bee <B@example.test>'],
        cc: ['a@example.test'],
        bcc: ['c@example.test'],
      },
      '/inboxes/inb-1/threads/thr-1/emails/eml-team': {
        id: 'eml-team',
        direction: 'outbound',
        from: 'Kortix <noreply@kortix.com>',
        to: ['agent.dev@kortixmail.com'],
      },
    });
    try {
      const sent = { projectId, inboxId: 'inb-1', inboxAddress: 'agent.dev@kortixmail.com', threadId: 'thr-1' };
      expect(await chargeSentInboxEmail({ ...sent, emailId: `eml-out-${projectId}` }, 're_test')).toBe('charged');
      // Another sender of the team writing to the inbox: Resend lists it in the thread as outbound for a
      // moment (seen live 2026-12-05), from that sender. Not the inbox's mail.
      expect(await chargeSentInboxEmail({ ...sent, emailId: 'eml-team' }, 're_test')).toBe('not_sent_by_inbox');
      expect(await chargeSentInboxEmail({ ...sent, emailId: 'eml-gone' }, 're_test')).toBe('not_sent_by_inbox');
    } finally {
      globalThis.fetch = realFetch;
    }
    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`email:message:eml-out-${projectId}`, 0.0027, 'Email: sent to 3 recipients'],
    ]);
  });

  test('the sweep charges mail whose webhook never arrived, once, and never mail from before its window', async () => {
    const connectionId = await inbox(true, { inbox_id: `inb-${projectId}`, billing_synced_at: '2026-12-05T12:00:00.000Z' });
    const self = 'agent.dev@kortixmail.com';
    const ib = `/inboxes/inb-${projectId}`;
    // The webhook already charged e1.
    await chargeReceivedInboxEmail({ projectId, inboxId: `inb-${projectId}`, emailId: `e1-${projectId}` });
    fakeResend({
      [`${ib}/threads`]: {
        has_more: true,
        data: [{ id: 'thr-new', received_at: '2026-12-05T12:10:00.000Z' }],
      },
      [`${ib}/threads?after=thr-new`]: {
        has_more: false,
        data: [{ id: 'thr-old', received_at: '2026-12-05T10:00:00.000Z' }],
      },
      [`${ib}/threads/thr-new/emails`]: {
        has_more: false,
        data: [
          { id: `e0-${projectId}`, direction: 'inbound', received_at: '2026-12-05T11:00:00.000Z' },
          { id: `e1-${projectId}`, direction: 'inbound', received_at: '2026-12-05T12:05:00.000Z' },
          { id: `e2-${projectId}`, direction: 'outbound', from: self, to: ['a@example.test', 'b@example.test'], received_at: '2026-12-05T12:10:00.000Z' },
          // Another inbox of the team writing here, listed as outbound for a moment: its sender pays.
          { id: `e3-${projectId}`, direction: 'outbound', from: 'other@kortixmail.com', to: [self], received_at: '2026-12-05T12:11:00.000Z' },
        ],
      },
    });
    const now = new Date('2026-12-05T12:15:00.000Z');
    try {
      expect(await reconcileManagedInboxEmails(now, 're_test')).toEqual({ inboxes: 1, emails: 2 });
    } finally {
      globalThis.fetch = realFetch;
    }
    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([
      [`email:message:e1-${projectId}`, 0.0009],
      [`email:message:e2-${projectId}`, 0.0018],
    ]);
    const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
    expect((row!.metadata as { billing_synced_at: string }).billing_synced_at).toBe(now.toISOString());
  });

  test('an inbox the sweep never read starts from now: nothing from before billing is charged', async () => {
    const connectionId = await inbox(true, { inbox_id: `inb-fresh-${projectId}` });
    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    try {
      await reconcileManagedInboxEmails(new Date('2026-12-05T12:00:00.000Z'), 're_test');
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(await emailDebits()).toEqual([]);
    const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
    expect((row!.metadata as { billing_synced_at: string }).billing_synced_at).toBe('2026-12-05T12:00:00.000Z');
  });

  test('a new managed inbox is refused when the wallet is empty', async () => {
    expect(await emailInboxSpendRefusal(projectId)).toBeNull();
    await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0' }).where(eq(creditAccounts.accountId, accountId));
    expect(await emailInboxSpendRefusal(projectId)).toBe('The workspace has no credits left. Add credits to create a Kortix inbox.');
  });
});
