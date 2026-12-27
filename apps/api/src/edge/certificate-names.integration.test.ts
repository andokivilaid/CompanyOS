/**
 * The weekly budget for new App and preview certificate names on a self-host
 * (edge/certificate-names.ts), against a real migrated database.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { edgeCertificateNames } from '@kortix/db';

const { db } = await import('../shared/db');
const {
  approveCertificateName,
  decideCertificateName,
  listApprovedCertificateNames,
  listSpentCertificateBudgets,
  NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK,
  NEW_CERTIFICATE_NAMES_PER_WEEK,
} = await import('./certificate-names');

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const account = (n: number) => `00000000-0000-4000-a000-0000000c${String(n).padStart(4, '0')}`;
const app = (i: number, n: number) => ({ hostname: `dev-store${i}-aaaaaaaaaaaaaaaa.apps.acme.com`, kind: 'app' as const, accountId: account(n) });
const preview = (i: number, n: number) => ({ hostname: `dev-p${3000 + i}-sbx-01aaaaaaaaaaaaaaaaaaaaaaaa.p.acme.com`, kind: 'preview' as const, accountId: account(n) });

beforeEach(async () => {
  await db.delete(edgeCertificateNames);
});

describe('new certificate names, per kind, for the deployment and for one account', () => {
  test('20 new App names a week for the deployment; previews have their own 20; a name approved before still renews', async () => {
    expect(NEW_CERTIFICATE_NAMES_PER_WEEK).toBe(20);
    // Accounts 1, 2 and 3 add 8, 8 and 4: no account reaches its own cap.
    for (let i = 0; i < 20; i++) expect(await decideCertificateName(app(i, Math.floor(i / 8) + 1), at(0))).toBe(true);
    expect(await decideCertificateName(app(20, 4), at(1))).toBe(false);
    expect(await decideCertificateName(app(0, 1), at(1))).toBe(true);
    expect(await decideCertificateName(preview(0, 4), at(1))).toBe(true);

    expect(await decideCertificateName(app(20, 4), at(6))).toBe(false);
    // A week after the first names, their slots come back.
    expect(await decideCertificateName(app(20, 4), at(7))).toBe(true);
  });

  test('one account adds at most 8 new names of a kind a week; other accounts and the other kind are untouched', async () => {
    expect(NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK).toBe(8);
    for (let i = 0; i < 8; i++) expect(await decideCertificateName(app(i, 1), at(0))).toBe(true);
    expect(await decideCertificateName(app(8, 1), at(0))).toBe(false);
    expect(await decideCertificateName(app(8, 2), at(0))).toBe(true);
    expect(await decideCertificateName(preview(0, 1), at(0))).toBe(true);
  });

  test('asks sent at once never pass either cap', async () => {
    // 5 accounts ask for 6 new names each at once: 30 asks, 20 fit the week.
    const asks = Array.from({ length: 30 }, (_, i) => decideCertificateName(app(i, (i % 5) + 1), at(0)));
    expect((await Promise.all(asks)).filter(Boolean)).toHaveLength(20);
    expect(await db.select().from(edgeCertificateNames)).toHaveLength(20);
    // 12 asks from one account at once: 8 fit.
    await db.delete(edgeCertificateNames);
    const one = Array.from({ length: 12 }, (_, i) => decideCertificateName(app(i, 9), at(0)));
    expect((await Promise.all(one)).filter(Boolean)).toHaveLength(8);
  });

  test('the snapshots the gate reads: every approved name, and the budgets spent now', async () => {
    for (let i = 0; i < 8; i++) await decideCertificateName(app(i, 1), at(0));
    expect(await listApprovedCertificateNames()).toContain(app(0, 1).hostname);
    expect(await listSpentCertificateBudgets(at(1))).toEqual([`app:${account(1)}`]);
    for (let i = 0; i < 8; i++) await decideCertificateName(app(10 + i, 2), at(0));
    for (let i = 0; i < 4; i++) await decideCertificateName(app(20 + i, 3), at(0));
    expect(new Set(await listSpentCertificateBudgets(at(1)))).toEqual(new Set([`app:${account(1)}`, `app:${account(2)}`, 'app']));
    expect(await listSpentCertificateBudgets(at(7))).toEqual([]);
  });

  test('the gate over the real tables: a new name is stored once, and its next ask passes from the snapshot', async () => {
    const name = app(0, 1);
    expect(await approveCertificateName({ ...name, hostname: name.hostname.toUpperCase() })).toBe(true);
    expect(await approveCertificateName(name)).toBe(true);
    expect(await db.select().from(edgeCertificateNames)).toHaveLength(1);
  });
});
