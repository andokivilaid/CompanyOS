import { describe, expect, test } from 'bun:test';
import { type DnsLookup, dohDnsLookup, ownershipProven, ownershipRecord, pointsAtTarget, txtValue } from './domain-dns';

/** A DNS answer set: TXT and CNAME records, and the addresses each name resolves to. */
function dns(records: { txt?: Record<string, string[]>; cname?: Record<string, string>; addresses?: Record<string, string[]> }): DnsLookup {
  return {
    txt: async (name) => records.txt?.[name] ?? [],
    cname: async (name) => records.cname?.[name] ?? null,
    addresses: async (name) => records.addresses?.[name] ?? [],
  };
}

describe('ownership record', () => {
  test('the TXT record proves control only with this domain\'s own token', async () => {
    const record = ownershipRecord('app.shop.example', 'abc123');
    expect(record).toEqual({ name: '_kortix.app.shop.example', value: 'kortix-verify=abc123' });
    expect(await ownershipProven(dns({ txt: { '_kortix.app.shop.example': ['v=spf1 -all', 'kortix-verify=abc123'] } }), 'app.shop.example', 'abc123')).toBe(true);
    expect(await ownershipProven(dns({ txt: { '_kortix.app.shop.example': ['kortix-verify=someone-else'] } }), 'app.shop.example', 'abc123')).toBe(false);
    // The record at the domain itself, not under _kortix, does not count.
    expect(await ownershipProven(dns({ txt: { 'app.shop.example': ['kortix-verify=abc123'] } }), 'app.shop.example', 'abc123')).toBe(false);
  });

  test('a TXT answer in DNS wire quoting is read as one value', () => {
    expect(txtValue('"kortix-verify=abc123"')).toBe('kortix-verify=abc123');
    expect(txtValue('"kortix-verify=" "abc123"')).toBe('kortix-verify=abc123');
    expect(txtValue('"say \\"hi\\""')).toBe('say "hi"');
    expect(txtValue('unquoted')).toBe('unquoted');
  });
});

describe('routing record', () => {
  const target = 'cname.apps.kortix.com';

  test('a CNAME to the target routes the domain, whatever its case or trailing dot', async () => {
    expect(await pointsAtTarget(dns({ cname: { 'app.shop.example': target } }), 'app.shop.example', `${target.toUpperCase()}.`)).toBe(true);
  });

  test('a root domain with a flattened CNAME or ALIAS routes when it resolves to the target\'s addresses', async () => {
    const answers = dns({ addresses: { 'shop.example': ['104.16.1.1'], [target]: ['104.16.1.1', '104.16.2.2'] } });
    expect(await pointsAtTarget(answers, 'shop.example', target)).toBe(true);
  });

  test('a domain that points elsewhere, or nowhere, does not route', async () => {
    expect(await pointsAtTarget(dns({ cname: { 'app.shop.example': 'shop.hosting.example' } }), 'app.shop.example', target)).toBe(false);
    expect(await pointsAtTarget(dns({ addresses: { 'shop.example': ['198.51.100.4'], [target]: ['104.16.1.1'] } }), 'shop.example', target)).toBe(false);
    // The target not resolving never counts as a match.
    expect(await pointsAtTarget(dns({ addresses: { 'shop.example': [] } }), 'shop.example', target)).toBe(false);
  });
});

describe('DNS over HTTPS', () => {
  test('reads TXT, CNAME and address answers; NXDOMAIN is an empty answer, SERVFAIL an error', async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const name = url.searchParams.get('name')!;
      const type = url.searchParams.get('type')!;
      asked.push(`${type} ${name}`);
      const answer = (Answer: unknown[], Status = 0) => Response.json({ Status, Answer });
      if (name === 'broken.example') return answer([], 2);
      if (type === 'TXT') return answer([{ name: `${name}.`, type: 16, data: '"kortix-verify=abc"' }]);
      if (type === 'CNAME') return answer([{ name: `${name}.`, type: 5, data: 'cname.apps.kortix.com.' }]);
      if (type === 'A') return answer([{ name: 'cname.apps.kortix.com.', type: 5, data: 'x.' }, { name: 'x.', type: 1, data: '104.16.1.1' }]);
      if (type === 'AAAA') return answer([], 3);
      return answer([]);
    }) as typeof fetch;
    const lookup = dohDnsLookup(fetchImpl);
    expect(await lookup.txt('_kortix.app.shop.example')).toEqual(['kortix-verify=abc']);
    expect(await lookup.cname('app.shop.example')).toBe('cname.apps.kortix.com');
    expect(await lookup.addresses('app.shop.example')).toEqual(['104.16.1.1']);
    await expect(lookup.txt('broken.example')).rejects.toThrow('status 2');
    expect(asked).toContain('AAAA app.shop.example');
  });
});
