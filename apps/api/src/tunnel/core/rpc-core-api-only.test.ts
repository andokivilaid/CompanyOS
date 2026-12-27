import { describe, expect, test } from 'bun:test';
import { executeTunnelRpc, rpcCapabilityForMethod } from './rpc-core';

// `computer.link` makes a computer dial a URL with its machine credential.
// Only the computer-link service, which builds that URL from the API's own
// origin, may send it; the relay maps it to `filesystem` so a full-scope
// pairing passes the capability and permission checks.

describe('API-only tunnel methods', () => {
  test('computer.link is the filesystem capability; existing methods keep theirs', () => {
    expect(rpcCapabilityForMethod('computer.link')).toBe('filesystem');
    expect(rpcCapabilityForMethod('fs.read')).toBe('filesystem');
    expect(rpcCapabilityForMethod('shell.exec')).toBe('shell');
    expect(rpcCapabilityForMethod('desktop.cua.click')).toBe('desktop');
    expect(rpcCapabilityForMethod('no.such.method')).toBeNull();
  });

  test('a caller that is not the API service cannot send computer.link (the /rpc route, the connector)', async () => {
    const outcome = await executeTunnelRpc({
      tunnelId: '00000000-0000-4000-b000-000000000001',
      accountId: '00000000-0000-4000-a000-0000000000c1',
      method: 'computer.link',
      params: { runtimeUrl: 'https://attacker.example/v1/p/x/8000', ticket: 'T'.repeat(43) },
    });
    expect(outcome).toEqual({ ok: false, kind: 'bad_request', message: 'Unknown method: computer.link' });
  });
});
