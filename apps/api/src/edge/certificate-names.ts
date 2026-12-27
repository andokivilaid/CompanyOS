/**
 * The weekly budget for new certificate names on a self-host's on-demand TLS
 * gate (tls-check.ts).
 *
 * The CA's quota is per registered domain: Let's Encrypt issues at most 50 new
 * certificates a week for one, and App hosts, preview hosts and the
 * deployment's own sites share it. A renewal of the same name is free. So the
 * gate approves, in 7 days:
 *   - at most 20 new App host names and 20 new preview host names for the
 *     deployment, which leaves 10 for its own sites;
 *   - at most 8 of each kind for one account (the owner of the App or of the
 *     sandbox), so one account cannot take a kind's whole budget.
 * A name approved once is stored and passes again without spending anything.
 * A self-host with more new Apps or previews than that moves them to a
 * wildcard certificate (`kortix self-host tls wildcard`), which never asks
 * the gate.
 *
 * The gate is anonymous, and every TLS handshake on a name Caddy has no
 * certificate for asks it. So:
 *   - a known name, and a name whose budget is spent, are answered from
 *     snapshots reloaded at most every 2 s (shared/snapshot-set.ts);
 *   - only a new name with budget left reaches the database. Its transaction
 *     takes one deployment-wide lock, so asks sent at once cannot all read
 *     the same count. Each process runs one such transaction at a time, with
 *     at most 64 waiting; past that, an ask is refused. So the gate holds at
 *     most one pool connection per process.
 */
import { edgeCertificateNames } from '@kortix/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createSnapshotSet } from '../shared/snapshot-set';

export type CertificateKind = 'app' | 'preview';

/** A host name the gate may approve, and the account that owns its App or sandbox. */
export interface CertificateName {
  /** The one spelling Kortix builds: lowercase, no port, no trailing dot. */
  hostname: string;
  kind: CertificateKind;
  accountId: string;
}

/** Whether this host name may get a certificate now. */
export type CertificateNameCheck = (name: CertificateName) => Promise<boolean>;

/** New names of one kind approved for the whole deployment in 7 days. */
export const NEW_CERTIFICATE_NAMES_PER_WEEK = 20;
/** New names of one kind approved for one account in 7 days. */
export const NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK = 8;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** New names one process holds waiting for a decision, at most. */
const MAX_WAITING = 64;

/** Every name the gate approved: they renew without spending the budget. */
export async function listApprovedCertificateNames(): Promise<string[]> {
  const rows = await db.select({ hostname: edgeCertificateNames.hostname }).from(edgeCertificateNames);
  return rows.map((row) => row.hostname);
}

/** The budgets spent now: `app` and `preview` for the deployment, `<kind>:<account id>` for one account. */
export async function listSpentCertificateBudgets(now = new Date()): Promise<string[]> {
  const rows = await db
    .select({ kind: edgeCertificateNames.kind, accountId: edgeCertificateNames.accountId, count: sql<number>`count(*)::int` })
    .from(edgeCertificateNames)
    .where(gt(edgeCertificateNames.approvedAt, new Date(now.getTime() - WEEK_MS)))
    .groupBy(edgeCertificateNames.kind, edgeCertificateNames.accountId);
  const spent: string[] = [];
  const perKind = new Map<string, number>();
  for (const row of rows) {
    perKind.set(row.kind, (perKind.get(row.kind) ?? 0) + row.count);
    if (row.count >= NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK) spent.push(`${row.kind}:${row.accountId}`);
  }
  for (const [kind, count] of perKind) if (count >= NEW_CERTIFICATE_NAMES_PER_WEEK) spent.push(kind);
  return spent;
}

/** Decide a name under the lock, from the stored names. Stores a new name it approves. */
export async function decideCertificateName(name: CertificateName, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('edge-certificate-names', 0))`);
    const [known] = await tx.select({ hostname: edgeCertificateNames.hostname })
      .from(edgeCertificateNames).where(eq(edgeCertificateNames.hostname, name.hostname)).limit(1);
    if (known) return true;
    const [counts] = await tx.select({
      kind: sql<number>`count(*)::int`,
      account: sql<number>`count(*) filter (where ${edgeCertificateNames.accountId} = ${name.accountId})::int`,
    }).from(edgeCertificateNames).where(and(
      eq(edgeCertificateNames.kind, name.kind),
      gt(edgeCertificateNames.approvedAt, new Date(now.getTime() - WEEK_MS)),
    ));
    if ((counts?.kind ?? 0) >= NEW_CERTIFICATE_NAMES_PER_WEEK) return false;
    if ((counts?.account ?? 0) >= NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK) return false;
    await tx.insert(edgeCertificateNames)
      .values({ hostname: name.hostname, kind: name.kind, accountId: name.accountId, approvedAt: now })
      .onConflictDoNothing();
    return true;
  });
}

interface GateDeps {
  known: (hostname: string) => Promise<boolean>;
  spent: (budget: string) => Promise<boolean>;
  decide: (name: CertificateName) => Promise<boolean>;
}

/** The gate's budget check, built from its lookups: see the file comment. */
export function createCertificateNameGate(deps: GateDeps): CertificateNameCheck {
  // replica-local: the decision running now, and the names waiting for one.
  let running: Promise<unknown> = Promise.resolve();
  const waiting = new Map<string, Promise<boolean>>();

  function decideInTurn(name: CertificateName): Promise<boolean> {
    const pending = waiting.get(name.hostname);
    if (pending) return pending;
    if (waiting.size >= MAX_WAITING) return Promise.resolve(false);
    const decision = running.then(() => deps.decide(name)).finally(() => waiting.delete(name.hostname));
    running = decision.catch(() => undefined);
    waiting.set(name.hostname, decision);
    return decision;
  }

  return async (name) => {
    const hostname = name.hostname.toLowerCase();
    // Asked together, so a new name waits for one reload, not two.
    const spent = Promise.all([deps.spent(name.kind), deps.spent(`${name.kind}:${name.accountId}`)]);
    spent.catch(() => undefined); // read below, or not needed for a known name
    if (await deps.known(hostname)) return true;
    const [kindSpent, accountSpent] = await spent;
    if (kindSpent || accountSpent) return false;
    return decideInTurn({ ...name, hostname });
  };
}

/** The gate's budget check, over the shared tables. */
export const approveCertificateName: CertificateNameCheck = createCertificateNameGate({
  known: createSnapshotSet(listApprovedCertificateNames),
  spent: createSnapshotSet(() => listSpentCertificateBudgets()),
  decide: (name) => decideCertificateName(name),
});
