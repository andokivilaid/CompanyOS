import { describe, expect, test } from 'bun:test';
import { classifyNetworkEntry, compileNetworkPolicy, networkProblems, NETWORK_ALLOW_MAX } from '../network';

describe('classifyNetworkEntry', () => {
  test.each([
    ['api.example.com', 'domain'],
    ['API.Example.com', 'domain'],
    ['*.example.com', 'wildcard'],
    ['203.0.113.7', 'ipv4'],
    ['203.0.113.0/24', 'cidr'],
    ['0.0.0.0/0', 'cidr'],
  ] as const)('%s is %s', (entry, kind) => {
    expect(classifyNetworkEntry(entry).kind).toBe(kind);
  });

  test.each([
    ['https://api.example.com', 'scheme'],
    ['api.example.com/v1', 'path'],
    ['api.example.com:443', 'port'],
    ['localhost', 'dot'],
    ['2001:db8::/32', 'IPv6'],
    ['203.0.113.0/33', 'prefix'],
    ['999.0.0.1', 'IPv4'],
    ['api*.example.com', 'wildcard'],
    ['*', 'everything'],
    ['', 'empty'],
  ])('%s is refused (%s)', (entry, word) => {
    const result = classifyNetworkEntry(entry);
    expect(result.kind).toBe('invalid');
    expect(result.kind === 'invalid' && result.problem.toLowerCase()).toContain(word.toLowerCase());
  });
});

describe('networkProblems', () => {
  test('omitted and empty maps are open and valid', () => {
    expect(networkProblems(undefined)).toEqual([]);
    expect(networkProblems({})).toEqual([]);
  });

  test('allow and deny together are refused', () => {
    expect(networkProblems({ allow: ['a.example.com'], deny: ['10.0.0.0/8'] })).toEqual([
      { path: '', message: 'set `allow` or `deny`, not both: `allow` already denies everything it does not list.' },
    ]);
  });

  test('deny takes addresses only', () => {
    expect(networkProblems({ deny: ['evil.example.com'] })).toEqual([
      { path: 'deny[0]', message: '`deny` takes IPv4 addresses and CIDR ranges only. To block a domain, use `allow` with the hosts you need.' },
    ]);
  });

  test('a deny wider than /8 is refused: it would cut Kortix off', () => {
    expect(networkProblems({ deny: ['0.0.0.0/0'] })[0]?.message).toContain('allow: []');
    expect(networkProblems({ deny: ['10.0.0.0/8'] })).toEqual([]);
  });

  test('allow over the cap is refused', () => {
    const allow = Array.from({ length: NETWORK_ALLOW_MAX + 1 }, (_, i) => `h${i}.example.com`);
    expect(networkProblems({ allow })[0]?.message).toContain(`at most ${NETWORK_ALLOW_MAX}`);
  });

  test('unknown keys and duplicate entries are named', () => {
    expect(networkProblems({ allow: ['a.example.com', 'A.example.com'], ports: [22] })).toEqual([
      { path: 'ports', message: 'is not a network key (allowed: allow, deny, residential_proxy).' },
      { path: 'allow[1]', message: '`a.example.com` is listed twice.' },
    ]);
  });
});

describe('compileNetworkPolicy', () => {
  const system = ['api.kortix.test', 'gateway.kortix.test'];

  test('omitted network is open: no provider policy', () => {
    expect(compileNetworkPolicy(undefined, system)).toEqual({ mode: 'open' });
    expect(compileNetworkPolicy({ residential_proxy: true }, system)).toEqual({ mode: 'open' });
  });

  test('allow denies everything else and always keeps the Kortix hosts', () => {
    expect(compileNetworkPolicy({ allow: ['PyPI.org', '*.example.com', '203.0.113.0/24'] }, system)).toEqual({
      mode: 'allow',
      allow: ['pypi.org', '*.example.com', '203.0.113.0/24', 'api.kortix.test', 'gateway.kortix.test'],
    });
  });

  test('allow: [] is no internet except Kortix', () => {
    expect(compileNetworkPolicy({ allow: [] }, system)).toEqual({ mode: 'allow', allow: system });
  });

  test('deny keeps the internet open except the ranges', () => {
    expect(compileNetworkPolicy({ deny: ['10.0.0.0/8', '198.51.100.9'] }, system)).toEqual({
      mode: 'deny',
      deny: ['10.0.0.0/8', '198.51.100.9/32'],
    });
  });

  test('a system host already listed is not repeated', () => {
    expect(compileNetworkPolicy({ allow: ['api.kortix.test'] }, system)).toEqual({ mode: 'allow', allow: system });
  });

  test('an invalid network throws: callers validate first', () => {
    expect(() => compileNetworkPolicy({ allow: ['https://x.example.com'] }, system)).toThrow();
  });
});
