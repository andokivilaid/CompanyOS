/**
 * App custom domains against a real PostgreSQL: a domain moves pending →
 * connecting → active as its DNS records and the edge allow, serves its App
 * from `connecting` on, is charged 30 credits once per 30-day period from the
 * day it first serves, fails and leaves the edge when the edge refuses it or
 * its DNS never arrives, and leaves the edge with its App. DNS, the edge and
 * the wallet are recorded fakes; the table and every query are real.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { accounts, appDeployments, appDomainEdgeReleases, appDomains, apps, projects, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, isNotNull, isNull, like } from 'drizzle-orm';

process.env.KORTIX_APPS_WORKER_ENABLED = 'false';

const { db } = await import('../shared/db');
const domains = await import('./domains');
const { customDomainRouteKey, customDomainServes, forgetCustomDomain } = await import('./domain-lookup');
const { listServedAppHosts } = await import('./public-proxy');
const listServedAppLabels = async () => (await listServedAppHosts()).map(([label]) => label);
const { appHostLabel } = await import('./hostnames');
const { spendEdgeOperation } = await import('./domain-edge-budget');
const { listLiveSandboxHostLabels } = await import('../sandbox-proxy/backend');
const { domainCnameTarget } = await import('./domain-edge');
type DomainEdge = import('./domain-edge').DomainEdge;
type EdgeHostnameState = import('./domain-edge').EdgeHostnameState;
type DnsLookup = import('./domain-dns').DnsLookup;

const ACCOUNT_ID = '00000000-0000-4000-a000-00000000d001';
const PROJECT_ID = '00000000-0000-4000-a000-00000000d002';
const APP_ID = '00000000-0000-4000-a000-00000000d003';
const OTHER_APP_ID = '00000000-0000-4000-a000-00000000d004';
const ROUTE_KEY = 'dddddddddddd0003';
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T12:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);

/** Public DNS as the check sees it. */
const txt = new Map<string, string[]>();
const cnames = new Map<string, string>();
const dns: DnsLookup = {
  txt: async (name) => txt.get(name) ?? [],
  cname: async (name) => cnames.get(name) ?? null,
  addresses: async () => [],
};

/** The edge: which hostnames it holds and what it says about each. */
const held = new Map<string, EdgeHostnameState>();
/** The edge does not answer a detach. */
let edgeDown = false;
/** The edge does not answer a status read. */
let statusDown = false;
const edgeCalls: string[] = [];
/** Every status read the edge answered. */
const statusReads: string[] = [];
const edge: DomainEdge = {
  kind: 'cloudflare',
  attach: async (hostname) => {
    edgeCalls.push(`attach ${hostname}`);
    if (!held.has(hostname)) held.set(hostname, { state: 'pending', detail: 'Waiting for the CNAME record.' });
    return { edgeHostnameId: `ch-${hostname}` };
  },
  status: async (hostname) => {
    if (statusDown) throw new Error('Cloudflare did not answer');
    statusReads.push(hostname);
    return held.get(hostname) ?? { state: 'failed', detail: 'Cloudflare no longer holds this hostname.' };
  },
  detach: async (hostname) => {
    if (edgeDown) throw new Error('Cloudflare did not answer');
    edgeCalls.push(`detach ${hostname}`);
    held.delete(hostname);
  },
};

/** The wallet: every period charged, by its idempotency key. */
const charges: string[] = [];
let walletDown = false;
const charge: typeof domains.chargeAppDomainPeriod = async (input) => {
  if (walletDown) throw new Error('wallet unavailable');
  charges.push(`app-domain:${input.domainId}:${input.period}`);
};
/** Whether the account can pay: null, or why it cannot. */
let unfunded: string | null = null;
const funded = async () => unfunded;
const deps = (now: Date) => ({ dns, edge, charge, funded, now });

async function cleanup() {
  await db.delete(appDomains).where(eq(appDomains.projectId, PROJECT_ID));
  // Each DB suite file has its own database: what the deletes above queued is this file's.
  await db.delete(appDomainEdgeReleases);
  await db.delete(apps).where(eq(apps.projectId, PROJECT_ID));
  await db.delete(projects).where(eq(projects.projectId, PROJECT_ID));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT_ID));
}

beforeEach(async () => {
  await cleanup();
  txt.clear();
  cnames.clear();
  held.clear();
  edgeCalls.length = 0;
  statusReads.length = 0;
  charges.length = 0;
  walletDown = false;
  edgeDown = false;
  statusDown = false;
  unfunded = null;
  await db.insert(accounts).values({ accountId: ACCOUNT_ID, name: 'custom domains test' });
  await db.insert(projects).values({
    projectId: PROJECT_ID, accountId: ACCOUNT_ID, name: 'custom domains test',
    repoUrl: 'https://example.test/domains.git', metadata: { experimental: { apps: true } },
  });
  await db.insert(apps).values([
    { appId: APP_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, slug: 'store', name: 'Store', routeKey: ROUTE_KEY },
    { appId: OTHER_APP_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, slug: 'blog', name: 'Blog', routeKey: 'dddddddddddd0004' },
  ]);
});

afterAll(cleanup);

async function app(appId = APP_ID) {
  const [row] = await db.select().from(apps).where(eq(apps.appId, appId));
  return row!;
}

/** Add a domain as if on T0, so the 7- and 14-day windows do not follow the wall clock. */
async function add(hostname: string, appId = APP_ID) {
  const added = await domains.addAppDomain({ app: await app(appId), hostname, userId: null });
  if (!added.created) return added;
  const [row] = await db.update(appDomains).set({ createdAt: T0 }).where(eq(appDomains.domainId, added.row.domainId)).returning();
  return { row: row!, created: true };
}

/** Spend the account's whole edge budget, as of `now`. */
async function spendEdgeBudget(now: Date) {
  while (await spendEdgeOperation(ACCOUNT_ID, now));
}

/** Publish the ownership TXT record of a domain. */
function proveOwnership(row: { hostname: string; verificationToken: string }) {
  txt.set(`_kortix.${row.hostname}`, [`kortix-verify=${row.verificationToken}`]);
}

async function serves(hostname: string) {
  forgetCustomDomain(hostname);
  return customDomainRouteKey(hostname);
}

describe('connecting a domain', () => {
  test('pending → connecting → active: it serves from connecting on, and the first 30 days are charged once, when it goes live', async () => {
    const { row, created } = await add('App.Shop.example');
    expect(created).toBe(true);
    expect(row.hostname).toBe('app.shop.example');
    expect(row.status).toBe('pending');

    // No TXT record yet: nothing on the edge, nothing served, nothing charged.
    let checked = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(checked.status).toBe('pending');
    expect(checked.lastError).toContain('_kortix.app.shop.example');
    expect(edgeCalls).toEqual([]);
    expect(await serves('app.shop.example')).toBeNull();

    // TXT record found: the edge holds the hostname and the App answers on it.
    proveOwnership(row);
    checked = await domains.checkAppDomain(checked, deps(at(0)), true);
    expect(checked.status).toBe('connecting');
    expect(checked.edgeHostnameId).toBe('ch-app.shop.example');
    expect(checked.lastError).toContain(`CNAME record`);
    expect(edgeCalls).toEqual(['attach app.shop.example']);
    expect(await serves('app.shop.example')).toBe(ROUTE_KEY);
    expect(charges).toEqual([]);

    // DNS points at Kortix and the certificate is issued: active, first period charged.
    cnames.set('app.shop.example', domainCnameTarget()!);
    held.set('app.shop.example', { state: 'active' });
    checked = await domains.checkAppDomain(checked, deps(at(1)), true);
    expect(checked.status).toBe('active');
    expect(checked.activatedAt).toEqual(at(1));
    expect(checked.lastError).toBeNull();
    expect(checked.chargedPeriods).toBe(1);
    expect(checked.nextChargeAt).toEqual(at(31));
    expect(charges).toEqual([`app-domain:${row.domainId}:0`]);

    // Checking an active domain again charges nothing.
    await domains.checkAppDomain(checked, deps(at(2)), true);
    expect(charges).toHaveLength(1);

    const view = domains.serializeAppDomain(checked, 'cname.apps.kortix.com');
    expect(view.dns_records.map((record) => [record.type, record.name, record.done])).toEqual([
      ['TXT', '_kortix.app.shop.example', true],
      ['CNAME', 'app.shop.example', true],
    ]);
    expect(view.credits_per_month).toBe(30);
  });

  test('the same hostname twice on one App answers the first; another App is refused once the first proved it', async () => {
    const first = await add('app.shop.example');
    const again = await add('https://app.shop.example/');
    expect(again.created).toBe(false);
    expect(again.row.domainId).toBe(first.row.domainId);
    proveOwnership(first.row);
    expect((await domains.checkAppDomain(first.row, deps(at(0)), true)).status).toBe('connecting');
    await expect(add('app.shop.example', OTHER_APP_ID)).rejects.toMatchObject({ code: 'app_domain_taken', status: 409 });
  });

  test('an App holds at most 5 domains', async () => {
    for (let i = 1; i <= domains.MAX_DOMAINS_PER_APP; i++) await add(`s${i}.shop.example`);
    await expect(add('s6.shop.example')).rejects.toMatchObject({ code: 'app_domain_limit', status: 409 });
  });

  test('an invalid or reserved hostname is refused before anything is stored', async () => {
    await expect(add('not a domain')).rejects.toMatchObject({ code: 'app_domain_invalid', status: 400 });
    expect(await domains.listAppDomains(APP_ID)).toEqual([]);
  });

  test('a check within 10 seconds of the last answers the stored state, without DNS or the edge', async () => {
    const { row } = await add('app.shop.example');
    const checked = await domains.checkAppDomain(row, deps(at(0)), true);
    proveOwnership(row);
    const reused = await domains.checkAppDomain(checked, deps(new Date(at(0).getTime() + 5_000)));
    expect(reused.status).toBe('pending');
    expect(edgeCalls).toEqual([]);
  });
});

describe('one hostname, several claims', () => {
  test('an unproven claim blocks no one: the App whose TXT record appears first gets the hostname', async () => {
    const squatter = await add('app.shop.example', OTHER_APP_ID);
    const owner = await add('app.shop.example');
    expect(owner.created).toBe(true);

    proveOwnership(owner.row);
    expect((await domains.checkAppDomain(owner.row, deps(at(0)), true)).status).toBe('connecting');
    expect(await serves('app.shop.example')).toBe(ROUTE_KEY);

    // The other claim, even with its own TXT record, now fails at its next check,
    // and never touches the edge the owner holds.
    proveOwnership(squatter.row);
    const lost = await domains.checkAppDomain(squatter.row, deps(at(0)), true);
    expect(lost.status).toBe('failed');
    expect(lost.lastError).toContain('another App');
    expect(edgeCalls).toEqual(['attach app.shop.example']);
    expect(await serves('app.shop.example')).toBe(ROUTE_KEY);
  });

  test('two claims proven at the same moment: the database keeps one, and the loser never detaches the winner', async () => {
    const winner = await add('app.shop.example', OTHER_APP_ID);
    const loser = await add('app.shop.example');
    proveOwnership(loser.row);
    // The winner connects while the loser's check is between its first read and its write.
    const racing: DnsLookup = {
      ...dns,
      txt: async (name) => {
        await db.update(appDomains).set({ status: 'connecting', edgeHostnameId: 'ch-app.shop.example' })
          .where(eq(appDomains.domainId, winner.row.domainId));
        return dns.txt(name);
      },
    };
    const lost = await domains.checkAppDomain(loser.row, { ...deps(at(0)), dns: racing }, true);
    expect(lost.status).toBe('failed');
    expect(lost.edgeHostnameId).toBeNull();
    expect(lost.lastError).toContain('another App');
    expect(edgeCalls).not.toContain('detach app.shop.example');
    expect(await serves('app.shop.example')).toBe('dddddddddddd0004');
  });

  test('removing a claim that lost never takes the winner off the edge', async () => {
    const owner = await add('app.shop.example');
    const squatter = await add('app.shop.example', OTHER_APP_ID);
    proveOwnership(owner.row);
    await domains.checkAppDomain(owner.row, deps(at(0)), true);
    const lost = await domains.checkAppDomain(squatter.row, deps(at(0)), true);
    expect(lost.status).toBe('failed');

    await domains.removeAppDomain(lost, edge);
    expect(edgeCalls).toEqual(['attach app.shop.example']);
    expect(await serves('app.shop.example')).toBe(ROUTE_KEY);
    expect(held.has('app.shop.example')).toBe(true);
  });

  test('a stale copy of a domain that no longer holds its hostname removes nothing from the edge', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const connecting = await domains.checkAppDomain(row, deps(at(0)), true);
    // The 14-day deadline takes it off the edge; another App then proves the hostname.
    await domains.checkAppDomain(connecting, deps(at(15)), true);
    const other = await add('app.shop.example', OTHER_APP_ID);
    proveOwnership(other.row);
    expect((await domains.checkAppDomain(other.row, deps(at(15)), true)).status).toBe('connecting');
    edgeCalls.length = 0;

    await domains.removeAppDomain(connecting, edge);
    expect(edgeCalls).toEqual([]);
    expect(await serves('app.shop.example')).toBe('dddddddddddd0004');
  });

  test("deleting the App of a claim that lost never takes the winner off the edge", async () => {
    const owner = await add('app.shop.example');
    const squatter = await add('app.shop.example', OTHER_APP_ID);
    proveOwnership(owner.row);
    await domains.checkAppDomain(owner.row, deps(at(0)), true);
    await domains.checkAppDomain(squatter.row, deps(at(0)), true);
    await db.update(apps).set({ deletedAt: at(0) }).where(eq(apps.appId, OTHER_APP_ID));
    edgeCalls.length = 0;

    expect((await domains.runAppDomainsTick(at(0), deps(at(0)))).removed).toBe(1);
    expect(edgeCalls).not.toContain('detach app.shop.example');
    expect(await serves('app.shop.example')).toBe(ROUTE_KEY);
  });
});

describe('removing a domain', () => {
  test('a removal the edge cannot finish stops serving and billing at once; the worker finishes it, and only then is the hostname free', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    cnames.set('app.shop.example', domainCnameTarget()!);
    held.set('app.shop.example', { state: 'active' });
    const active = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(active.status).toBe('active');
    charges.length = 0;

    edgeDown = true;
    await domains.requestAppDomainRemoval(active, edge);
    expect(await serves('app.shop.example')).toBeNull();
    expect(await domains.listAppDomains(APP_ID)).toEqual([]);
    expect(await domains.findAppDomain(APP_ID, row.domainId)).toBeNull();
    expect(await domains.chargeDueAppDomains(at(31), charge, { edge, funded })).toBe(0);
    // It keeps its hostname until the edge lets it go: no App can take it yet.
    await expect(add('app.shop.example', OTHER_APP_ID)).rejects.toMatchObject({ code: 'app_domain_taken' });
    await expect(add('app.shop.example')).rejects.toMatchObject({ code: 'app_domain_removing' });

    edgeDown = false;
    expect((await domains.runAppDomainsTick(at(31), deps(at(31)))).removed).toBe(1);
    expect(edgeCalls).toContain('detach app.shop.example');
    expect(charges).toEqual([]);
    expect((await add('app.shop.example', OTHER_APP_ID)).created).toBe(true);
  });

  test('an account holds at most 20 custom domains across its Apps; a removed one counts until it has left the edge', async () => {
    await db.insert(appDomains).values(Array.from({ length: 20 }, (_, i) => ({
      appId: OTHER_APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: `d${i}.shop.example`, verificationToken: `t${i}`,
      ...(i === 0 ? { status: 'active' as const, edgeHostnameId: 'ch-d0.shop.example' } : {}),
    })));
    held.set('d0.shop.example', { state: 'active' });
    await expect(add('app.shop.example')).rejects.toMatchObject({ code: 'app_domain_limit' });

    edgeDown = true;
    const [d0] = await db.select().from(appDomains).where(eq(appDomains.hostname, 'd0.shop.example'));
    await domains.requestAppDomainRemoval(d0!, edge, at(0));
    // Its route is still on the zone: it still counts.
    await expect(add('app.shop.example')).rejects.toMatchObject({ code: 'app_domain_limit' });

    edgeDown = false;
    await domains.runAppDomainsTick(at(1), deps(at(1)));
    expect(edgeCalls).toContain('detach d0.shop.example');
    expect((await add('app.shop.example')).created).toBe(true);
  });

  test('an account gets 12 checks a minute that a person or agent asks for; past that a domain answers as last checked', async () => {
    const rows = await db.insert(appDomains).values(Array.from({ length: 13 }, (_, i) => ({
      appId: OTHER_APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: `c${i}.shop.example`, verificationToken: `t${i}`,
    }))).returning();
    const results = [];
    for (const row of rows) results.push(await domains.checkAppDomainNow(row, deps(at(0))));
    expect(results.slice(0, 12).every((result) => result.lastCheckedAt !== null)).toBe(true);
    expect(results[12]!.lastCheckedAt).toBeNull();
  });
});

describe('one account and the Cloudflare token every account shares', () => {
  /** `count` domains of one account that hold their hostname and wait for the certificate. */
  async function connecting(count: number) {
    const rows = await db.insert(appDomains).values(Array.from({ length: count }, (_, i) => ({
      appId: OTHER_APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: `e${i}.shop.example`, verificationToken: `t${i}`,
      status: 'connecting' as const, edgeHostnameId: `ch-e${i}.shop.example`, verifiedAt: T0, createdAt: T0,
    }))).returning();
    for (const row of rows) held.set(row.hostname, { state: 'pending', detail: 'Issuing the certificate.' });
    return rows;
  }
  const seconds = (s: number) => new Date(T0.getTime() + s * 1000);

  test('adds sent at once never pass the 5-per-App cap', async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => add(`p${i}.shop.example`)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'app_domain_limit' });
    }
    expect(await domains.listAppDomains(APP_ID)).toHaveLength(5);
  });

  test('checks people ask for spend one budget in every web process: 12 edge operations a minute per account', async () => {
    const rows = await connecting(13);
    for (const row of rows) await domains.checkAppDomain(row, { ...deps(seconds(0)), budgeted: true }, true);
    expect(statusReads).toHaveLength(12);
    // The budget refused the 13th: nothing was checked, so nothing is stored.
    const unchecked = await db.select().from(appDomains)
      .where(and(eq(appDomains.accountId, ACCOUNT_ID), isNull(appDomains.lastCheckedAt)));
    expect(unchecked).toHaveLength(1);
    const waiting = unchecked[0]!;
    expect(waiting).toMatchObject({ status: 'connecting', lastError: null });

    // A check in another process, one second later: the same budget, still spent.
    const row = rows.find((candidate) => candidate.domainId === waiting!.domainId)!;
    await domains.checkAppDomain(row, { ...deps(seconds(1)), budgeted: true }, true);
    expect(statusReads).toHaveLength(12);
    // One operation comes back every 5 seconds.
    await domains.checkAppDomain(row, { ...deps(seconds(5)), budgeted: true }, true);
    expect(statusReads).toHaveLength(13);
  });

  test('a spent budget never keeps a serving domain unbilled: the worker reads its status and starts the charge', async () => {
    const rows = await connecting(13);
    for (const row of rows) await domains.checkAppDomain(row, { ...deps(seconds(0)), budgeted: true }, true);
    await spendEdgeBudget(seconds(11));
    for (const row of rows) held.set(row.hostname, { state: 'active' });

    // Five of one account per tick: 13 domains take three ticks.
    expect((await domains.runAppDomainsTick(seconds(11), deps(seconds(11)))).checked).toBe(5);
    expect((await domains.runAppDomainsTick(seconds(22), deps(seconds(22)))).checked).toBe(5);
    expect((await domains.runAppDomainsTick(seconds(33), deps(seconds(33)))).checked).toBe(3);
    const states = await db.select({ status: appDomains.status }).from(appDomains).where(eq(appDomains.accountId, ACCOUNT_ID));
    expect(states.every((state) => state.status === 'active')).toBe(true);
    expect(charges).toHaveLength(13);
  });

  test("a check the budget refused stores nothing, and a person's recent check never delays the worker's", async () => {
    const [row] = await connecting(1);
    await spendEdgeBudget(seconds(0));
    const answered = await domains.checkAppDomain(row!, { ...deps(seconds(0)), budgeted: true }, true);
    expect(answered).toEqual(row!);
    const [stored] = await db.select().from(appDomains).where(eq(appDomains.domainId, row!.domainId));
    expect(stored).toMatchObject({ lastCheckedAt: null, lastError: null, status: 'connecting' });

    // A person's check one second before the tick: the worker still reads the
    // status, moves the serving domain to active and starts its charge.
    held.set(row!.hostname, { state: 'active' });
    await db.update(appDomains).set({ lastCheckedAt: seconds(1) }).where(eq(appDomains.domainId, row!.domainId));
    await domains.runAppDomainsTick(seconds(2), deps(seconds(2)));
    const [active] = await db.select().from(appDomains).where(eq(appDomains.domainId, row!.domainId));
    expect(active?.status).toBe('active');
    expect(charges).toEqual([`app-domain:${row!.domainId}:0`]);
  });

  test('a removal never waits for the budget: it leaves the edge at once', async () => {
    const rows = await connecting(12);
    await spendEdgeBudget(seconds(0));

    await domains.requestAppDomainRemoval(rows[0]!, edge, seconds(1));
    expect(edgeCalls).toContain(`detach ${rows[0]!.hostname}`);
    expect(await db.select().from(appDomains).where(eq(appDomains.domainId, rows[0]!.domainId))).toEqual([]);
    expect(await serves(rows[0]!.hostname)).toBeNull();
    expect(await db.select().from(appDomainEdgeReleases)).toEqual([]);
  });
});

describe('the row records everything the edge holds for it', () => {
  test('an attach whose status read fails is stored, so a removal takes the hostname off the edge', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    statusDown = true;
    const checked = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(edgeCalls).toEqual(['attach app.shop.example']);
    expect(checked).toMatchObject({ status: 'connecting', edgeHostnameId: 'ch-app.shop.example' });
    expect(checked.lastError).toContain('could not finish');

    statusDown = false;
    await domains.requestAppDomainRemoval(checked, edge, at(0));
    expect(edgeCalls).toContain('detach app.shop.example');
    expect(held.has('app.shop.example')).toBe(false);
  });

  test('a domain removed while its check attaches leaves nothing on the edge', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const racing: DomainEdge = {
      ...edge,
      attach: async (hostname) => {
        const attached = await edge.attach(hostname);
        await domains.requestAppDomainRemoval(row, edge, at(0));
        return attached;
      },
    };
    await expect(domains.checkAppDomain(row, { ...deps(at(0)), edge: racing }, true)).rejects.toMatchObject({ code: 'app_domain_not_found' });
    expect(held.has('app.shop.example')).toBe(false);
    expect(await db.select().from(appDomains).where(eq(appDomains.domainId, row.domainId))).toEqual([]);
  });
});

describe('a domain deleted outright', () => {
  async function connected() {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const checked = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(checked.status).toBe('connecting');
    return checked;
  }

  test('a domain deleted with its account, workspace or App leaves the edge at the next tick', async () => {
    const row = await connected();
    // A hard delete of the App cascades to its domains, as an account or workspace deletion does.
    await db.delete(apps).where(eq(apps.appId, APP_ID));
    expect(await db.select().from(appDomains).where(eq(appDomains.domainId, row.domainId))).toEqual([]);
    expect(held.has('app.shop.example')).toBe(true);

    await domains.runAppDomainsTick(at(1), deps(at(1)));
    expect(edgeCalls).toContain('detach app.shop.example');
    expect(held.has('app.shop.example')).toBe(false);
    expect(await db.select().from(appDomainEdgeReleases)).toEqual([]);
  });

  test('a hostname another App holds again by then stays on the edge', async () => {
    await connected();
    await db.delete(apps).where(eq(apps.appId, APP_ID));
    const { row: next } = await add('app.shop.example', OTHER_APP_ID);
    proveOwnership(next);
    expect((await domains.checkAppDomain(next, deps(at(1)), true)).status).toBe('connecting');
    edgeCalls.length = 0;

    await domains.runAppDomainsTick(at(1), deps(at(1)));
    expect(edgeCalls).not.toContain('detach app.shop.example');
    expect(held.has('app.shop.example')).toBe(true);
    expect(await db.select().from(appDomainEdgeReleases)).toEqual([]);
  });

  test('a domain whose removal the edge has not finished still leaves the edge when its App is deleted', async () => {
    const row = await connected();
    edgeDown = true;
    await domains.requestAppDomainRemoval(row, edge, at(0));
    expect(held.has('app.shop.example')).toBe(true);
    await db.delete(apps).where(eq(apps.appId, APP_ID));

    edgeDown = false;
    await domains.runAppDomainsTick(at(1), deps(at(1)));
    expect(held.has('app.shop.example')).toBe(false);
    expect(await db.select().from(appDomainEdgeReleases)).toEqual([]);
  });

  test('a removal Kortix runs itself queues nothing: it takes the hostname off the edge first', async () => {
    const row = await connected();
    await domains.requestAppDomainRemoval(row, edge, at(0));
    await db.update(apps).set({ deletedAt: at(0) }).where(eq(apps.appId, OTHER_APP_ID));
    const { row: other } = await db.insert(appDomains).values({
      appId: OTHER_APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: 'blog.shop.example', verificationToken: 't',
      status: 'active', edgeHostnameId: 'ch-blog.shop.example',
    }).returning().then(([inserted]) => ({ row: inserted! }));
    expect(other.status).toBe('active');
    await domains.runAppDomainsTick(at(1), deps(at(1)));
    expect(edgeCalls.filter((call) => call.startsWith('detach '))).toEqual(['detach app.shop.example', 'detach blog.shop.example']);
    expect(await db.select().from(appDomainEdgeReleases)).toEqual([]);
  });
});

describe("enforcement never waits for the account's edge budget", () => {
  test('an unpaid renewal leaves the edge although the account spent its budget', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    cnames.set('app.shop.example', domainCnameTarget()!);
    held.set('app.shop.example', { state: 'active' });
    expect((await domains.checkAppDomain(row, deps(at(0)), true)).status).toBe('active');

    await spendEdgeBudget(at(31));
    unfunded = 'This account has no credits.';
    expect(await domains.chargeDueAppDomains(at(31), charge, { edge, funded })).toBe(0);
    expect(edgeCalls).toContain('detach app.shop.example');
    expect((await domains.findAppDomain(APP_ID, row.domainId))?.status).toBe('failed');
  });

  test('a domain past its 14-day connect deadline leaves the edge although the account spent its budget', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const connecting = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(connecting.status).toBe('connecting');

    await spendEdgeBudget(at(15));
    const late = await domains.checkAppDomain(connecting, deps(at(15)), true);
    expect(late.status).toBe('failed');
    expect(edgeCalls).toContain('detach app.shop.example');
  });
});

describe('what the on-demand TLS gate reads', () => {
  test('served Apps, live sandboxes and serving custom domains, each from one query', async () => {
    // Each App's own host under its current slug, and the named services its active release declares.
    const [deployment] = await db.insert(appDeployments).values({
      appId: APP_ID, version: 1, status: 'ready', sourceKind: 'bundle', runtimeVersion: 'test', createdBy: ACCOUNT_ID,
      config: { services: [{ name: 'http', processes: ['web'] }, { name: 'api', processes: ['web'] }] },
    }).returning();
    await db.update(apps).set({ activeDeploymentId: deployment!.deploymentId }).where(eq(apps.appId, APP_ID));
    const store = { slug: 'store', routeKey: ROUTE_KEY };
    const blog = { slug: 'blog', routeKey: 'dddddddddddd0004' };
    expect(await listServedAppLabels()).toEqual(expect.arrayContaining(
      [appHostLabel(store, 'http'), appHostLabel(store, 'api'), appHostLabel(blog, 'http')],
    ));
    expect(await listServedAppLabels()).not.toContain(appHostLabel(blog, 'api'));
    // Each label comes with the account that owns its App: its new names spend that account's budget.
    expect(await listServedAppHosts()).toContainEqual([appHostLabel(store, 'api'), ACCOUNT_ID] as [string, string]);
    await db.update(apps).set({ deletedAt: at(0) }).where(eq(apps.appId, OTHER_APP_ID));
    expect(await listServedAppLabels()).not.toContain(appHostLabel(blog, 'http'));

    // A sandbox with an identity can never be deleted (a database trigger), and
    // every DB suite file has its own database: these rows stay, on their own ids.
    const sandbox = { accountId: '00000000-0000-4000-a000-00000000d0a0', projectId: '00000000-0000-4000-a000-00000000d0a0' };
    await db.insert(sessionSandboxes).values([
      { ...sandbox, sandboxId: '00000000-0000-4000-a000-00000000d0a1', sessionId: 'tls-gate-sandbox-1', externalId: 'SBX_01Live', status: 'stopped' },
      { ...sandbox, sandboxId: '00000000-0000-4000-a000-00000000d0a2', sessionId: 'tls-gate-sandbox-2', externalId: 'sbx_01gone', status: 'archived' },
    ]).onConflictDoNothing();
    const labels = await listLiveSandboxHostLabels();
    expect(labels).toContain('sbx-01live');
    expect(labels).not.toContain('sbx-01gone');

    // The first read of the custom-domain snapshot in this process loads it
    // now. A miss would wait for the next load (shared/snapshot-set.test.ts).
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    await domains.checkAppDomain(row, deps(at(0)), true);
    expect(await customDomainServes('app.shop.example')).toBe(true);
  });
});

describe('failures', () => {
  test('a domain whose DNS never reaches Kortix leaves the edge after 14 days and stops serving', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const connecting = await domains.checkAppDomain(row, deps(at(0)), true);
    expect(connecting.status).toBe('connecting');
    const late = await domains.checkAppDomain(connecting, deps(at(15)), true);
    expect(late.status).toBe('failed');
    expect(late.lastError).toContain('14 days');
    expect(edgeCalls).toEqual(['attach app.shop.example', 'detach app.shop.example']);
    expect(await serves('app.shop.example')).toBeNull();

    // Verifying again reconnects it, and the deadline restarts.
    const again = await domains.checkAppDomain(late, deps(at(16)), true);
    expect(again.status).toBe('connecting');
    expect(again.verifiedAt).toEqual(at(16));
  });

  test('an edge refusal fails the domain, takes it off the edge and says why', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    const connecting = await domains.checkAppDomain(row, deps(at(0)), true);
    held.set('app.shop.example', { state: 'failed', detail: 'The certificate could not be issued (validation_timed_out).' });
    const failed = await domains.checkAppDomain(connecting, deps(at(1)), true);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('validation_timed_out');
    expect(edgeCalls.at(-1)).toBe('detach app.shop.example');
  });

  test('DNS or the edge not answering keeps the state and says the check retries', async () => {
    const { row } = await add('app.shop.example');
    const down: DnsLookup = { ...dns, txt: async () => { throw new Error('DNS lookup answered HTTP 502'); } };
    const kept = await domains.checkAppDomain(row, { ...deps(at(0)), dns: down }, true);
    expect(kept.status).toBe('pending');
    expect(kept.lastError).toContain('retries');
  });
});

describe('billing', () => {
  async function activeDomain(now: Date) {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    cnames.set('app.shop.example', domainCnameTarget()!);
    held.set('app.shop.example', { state: 'active' });
    return domains.checkAppDomain(row, deps(now), true);
  }

  test('one charge per 30 days, never twice for one period', async () => {
    const active = await activeDomain(at(0));
    expect(await domains.chargeDueAppDomains(at(29), charge)).toBe(0);
    expect(await domains.chargeDueAppDomains(at(30), charge)).toBe(1);
    expect(await domains.chargeDueAppDomains(at(30), charge)).toBe(0);
    expect(charges).toEqual([`app-domain:${active.domainId}:0`, `app-domain:${active.domainId}:1`]);
    const [row] = await db.select().from(appDomains).where(eq(appDomains.domainId, active.domainId));
    expect(row!.chargedPeriods).toBe(2);
    expect(row!.nextChargeAt).toEqual(at(60));
  });

  test('a charge that fails is retried on the next pass with the same period', async () => {
    const active = await activeDomain(at(0));
    walletDown = true;
    expect(await domains.chargeDueAppDomains(at(30), charge)).toBe(0);
    walletDown = false;
    expect(await domains.chargeDueAppDomains(at(30), charge)).toBe(1);
    expect(charges).toEqual([`app-domain:${active.domainId}:0`, `app-domain:${active.domainId}:1`]);
  });

  test('a first charge that fails at activation is retried by the worker; the domain serves meanwhile', async () => {
    walletDown = true;
    const active = await activeDomain(at(0));
    expect(active.status).toBe('active');
    expect(active.chargedPeriods).toBe(0);
    expect(active.nextChargeAt).toEqual(at(0));
    walletDown = false;
    expect(await domains.chargeDueAppDomains(at(0), charge)).toBe(1);
    expect(charges).toEqual([`app-domain:${active.domainId}:0`]);
  });

  test('the worker connects a domain only for an account that can pay', async () => {
    const { row } = await add('app.shop.example');
    proveOwnership(row);
    unfunded = 'No credits left.';
    await domains.runAppDomainsTick(at(0), deps(at(0)));
    let [stored] = await db.select().from(appDomains).where(eq(appDomains.domainId, row.domainId));
    expect(stored!.status).toBe('pending');
    expect(stored!.lastError).toContain('No credits left.');
    expect(edgeCalls).toEqual([]);

    unfunded = null;
    await domains.runAppDomainsTick(at(1), deps(at(1)));
    [stored] = await db.select().from(appDomains).where(eq(appDomains.domainId, row.domainId));
    expect(stored!.status).toBe('connecting');
  });

  test('a renewal the account cannot pay disconnects the domain and stops its charge; verifying after a top-up restarts it', async () => {
    const active = await activeDomain(at(0));
    unfunded = 'No credits left.';
    expect(await domains.chargeDueAppDomains(at(30), charge, { edge, funded })).toBe(0);
    let [row] = await db.select().from(appDomains).where(eq(appDomains.domainId, active.domainId));
    expect(row!.status).toBe('failed');
    expect(row!.nextChargeAt).toBeNull();
    expect(row!.edgeHostnameId).toBeNull();
    expect(row!.lastError).toContain('No credits left.');
    expect(edgeCalls.at(-1)).toBe('detach app.shop.example');
    expect(await serves('app.shop.example')).toBeNull();
    expect(await domains.chargeDueAppDomains(at(60), charge, { edge, funded })).toBe(0);
    expect(charges).toEqual([`app-domain:${active.domainId}:0`]);

    unfunded = null;
    held.set('app.shop.example', { state: 'active' });
    row = await domains.checkAppDomain(row!, deps(at(61)), true);
    expect(row.status).toBe('active');
    expect(charges).toEqual([`app-domain:${active.domainId}:0`, `app-domain:${active.domainId}:1`]);
  });

  test('a removed domain leaves the edge and is never charged again', async () => {
    const active = await activeDomain(at(0));
    await domains.removeAppDomain(active, edge);
    expect(edgeCalls.at(-1)).toBe('detach app.shop.example');
    expect(await domains.chargeDueAppDomains(at(30), charge)).toBe(0);
    expect(await serves('app.shop.example')).toBeNull();
  });
});

describe('the worker tick', () => {
  test("removes a deleted App's domains from the edge, checks the open ones, and charges what is due", async () => {
    const { row: open } = await add('open.shop.example');
    proveOwnership(open);
    const { row: orphan } = await add('old.shop.example', OTHER_APP_ID);
    proveOwnership(orphan);
    await domains.checkAppDomain(orphan, deps(at(0)), true);
    await db.update(apps).set({ deletedAt: at(0) }).where(eq(apps.appId, OTHER_APP_ID));

    const result = await domains.runAppDomainsTick(at(0), deps(at(0)));
    expect(result).toEqual({ removed: 1, checked: 1, charged: 0 });
    expect(edgeCalls).toContain('detach old.shop.example');
    expect(await db.select().from(appDomains).where(inArray(appDomains.domainId, [orphan.domainId]))).toEqual([]);
    const [checked] = await db.select().from(appDomains).where(eq(appDomains.domainId, open.domainId));
    expect(checked!.status).toBe('connecting');
  });

  test('a pile of new pending rows never keeps a connecting domain unchecked: each batch gives one account 5 rows, oldest first', async () => {
    // A serving domain waiting for its certificate, last checked an hour ago.
    const [serving] = await db.insert(appDomains).values({
      appId: APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: 'live.shop.example', verificationToken: 't',
      status: 'connecting', edgeHostnameId: 'ch-live.shop.example', verifiedAt: at(-1), createdAt: at(-1),
      lastCheckedAt: new Date(T0.getTime() - 60 * 60 * 1000),
    }).returning();
    held.set('live.shop.example', { state: 'active' });
    // 120 throwaway pending rows, never checked, the newest added last.
    await db.insert(appDomains).values(Array.from({ length: 120 }, (_, i) => ({
      appId: OTHER_APP_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, hostname: `junk${i}.shop.example`, verificationToken: `t${i}`,
      createdAt: new Date(T0.getTime() - (120 - i) * 1000),
    })));

    expect((await domains.runAppDomainsTick(T0, deps(T0))).checked).toBe(6);
    const [live] = await db.select().from(appDomains).where(eq(appDomains.domainId, serving!.domainId));
    expect(live!.status).toBe('active');
    expect(charges).toHaveLength(1);
    const checkedJunk = await db.select({ hostname: appDomains.hostname }).from(appDomains)
      .where(and(like(appDomains.hostname, 'junk%'), isNotNull(appDomains.lastCheckedAt)));
    expect(checkedJunk.map((row) => row.hostname).sort()).toEqual(['junk0.shop.example', 'junk1.shop.example', 'junk2.shop.example', 'junk3.shop.example', 'junk4.shop.example']);
  });

  test('a pending domain is checked by the worker for 7 days, then only when someone verifies it', async () => {
    await add('slow.shop.example');
    expect((await domains.runAppDomainsTick(at(6), deps(at(6)))).checked).toBe(1);
    expect((await domains.runAppDomainsTick(at(8), deps(at(8)))).checked).toBe(0);
  });
});
