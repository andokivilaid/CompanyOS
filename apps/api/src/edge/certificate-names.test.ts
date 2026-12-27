/**
 * The certificate-name gate's own rules (certificate-names.ts): which asks
 * reach the database, and how many at once. The counts are in
 * certificate-names.integration.test.ts.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../shared/db', () => ({ db: {} }));
const { createCertificateNameGate } = await import('./certificate-names');

type Name = { hostname: string; kind: 'app' | 'preview'; accountId: string };
const name = (hostname: string, accountId = 'acct-1'): Name => ({ hostname, kind: 'app', accountId });

function gate(options: { known?: string[]; spent?: string[]; decide?: (name: Name) => Promise<boolean> } = {}) {
  const decided: string[] = [];
  let running = 0;
  let mostAtOnce = 0;
  const check = createCertificateNameGate({
    known: async (hostname) => (options.known ?? []).includes(hostname),
    spent: async (budget) => (options.spent ?? []).includes(budget),
    decide: async (asked) => {
      decided.push(asked.hostname);
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return options.decide ? await options.decide(asked) : true;
      } finally {
        running -= 1;
      }
    },
  });
  return { check, decided, mostAtOnce: () => mostAtOnce };
}

describe('the certificate-name gate', () => {
  test('a known name passes without a decision, whatever its budget', async () => {
    const { check, decided } = gate({ known: ['a.apps.acme.com'], spent: ['app'] });
    expect(await check(name('A.apps.acme.com'))).toBe(true);
    expect(decided).toEqual([]);
  });

  test("a new name is refused without a decision when its kind's or its account's budget is spent", async () => {
    expect(await gate({ spent: ['app'] }).check(name('a.apps.acme.com'))).toBe(false);
    const spentAccount = gate({ spent: ['app:acct-1'] });
    expect(await spentAccount.check(name('a.apps.acme.com'))).toBe(false);
    expect(spentAccount.decided).toEqual([]);
    // Another account, or the other kind, still has budget.
    expect(await spentAccount.check(name('b.apps.acme.com', 'acct-2'))).toBe(true);
    expect(await spentAccount.check({ hostname: 'c.p.acme.com', kind: 'preview', accountId: 'acct-1' })).toBe(true);
  });

  test('handshakes for one new name at once share one decision', async () => {
    const { check, decided } = gate();
    const answers = await Promise.all(Array.from({ length: 20 }, () => check(name('new.apps.acme.com'))));
    expect(answers.every(Boolean)).toBe(true);
    expect(decided).toEqual(['new.apps.acme.com']);
  });

  test('a process decides one new name at a time, and refuses past 64 waiting', async () => {
    const { check, decided, mostAtOnce } = gate();
    const answers = await Promise.all(Array.from({ length: 70 }, (_, i) => check(name(`n${i}.apps.acme.com`))));
    expect(mostAtOnce()).toBe(1);
    expect(decided).toHaveLength(64);
    expect(answers.filter((answer) => !answer)).toHaveLength(6);
  });

  test('a failed decision fails its own asks only', async () => {
    const { check } = gate({
      decide: async (asked) => {
        if (asked.hostname === 'broken.apps.acme.com') throw new Error('database down');
        return true;
      },
    });
    const broken = check(name('broken.apps.acme.com'));
    const next = check(name('next.apps.acme.com'));
    await expect(broken).rejects.toThrow('database down');
    expect(await next).toBe(true);
  });
});
