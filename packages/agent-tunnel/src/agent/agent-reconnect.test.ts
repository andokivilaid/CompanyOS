import { afterEach, describe, expect, test } from 'bun:test';

import { TunnelAgent, type TunnelAgentStatus } from './agent';
import { CapabilityRegistry } from './capabilities/index';
import { loadConfig } from './config';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRelay, TEST_CONFIG, quiet, until } from './agent-fixtures';

const RealWebSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = RealWebSocket;
});

/** Node 22's built-in WebSocket on a refused connection: 'error', and no 'close'. */
class ErrorOnlyWebSocket extends EventTarget {
  static OPEN = 1;
  static created = 0;
  readyState = 3;
  constructor(_url: URL) {
    super();
    ErrorOnlyWebSocket.created++;
    setTimeout(() => this.dispatchEvent(new Event('error')), 5);
  }
  close() {}
  send() {}
}

describe('TunnelAgent connection status', () => {
  test('reconnects and reports offline when the relay is unreachable and no close event follows', async () => {
    globalThis.WebSocket = ErrorOnlyWebSocket as unknown as typeof WebSocket;
    ErrorOnlyWebSocket.created = 0;
    const statuses: TunnelAgentStatus[] = [];
    const agent = new TunnelAgent(
      loadConfig({
        apiUrl: 'http://127.0.0.1:9/v1/tunnel',
        token: 'kortix_tnl_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
        tunnelId: '00000000-0000-4000-8000-000000000001',
      }),
      new CapabilityRegistry(),
      { onStatus: (status) => statuses.push(status) },
    );
    const originalWrite = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      agent.connect();
      // error at 5 ms, stand-in close at ~1 s, reconnect after the 1 s backoff.
      await Bun.sleep(2_300);
    } finally {
      agent.disconnect();
      process.stdout.write = originalWrite;
    }
    expect(ErrorOnlyWebSocket.created).toBeGreaterThanOrEqual(2);
    expect(statuses.slice(0, 3)).toEqual(['connecting', 'offline', 'connecting']);
  });
});

describe('liveness watchdog (R1)', () => {
  test('no relay ping for the liveness window closes the socket with 4000 and reconnects', async () => {
    FakeRelay.sockets = [];
    globalThis.WebSocket = FakeRelay as unknown as typeof WebSocket;
    const statuses: TunnelAgentStatus[] = [];
    const agent = new TunnelAgent(loadConfig(TEST_CONFIG), new CapabilityRegistry(), { onStatus: (s) => statuses.push(s) }, {
      livenessTimeoutMs: 150,
      watchdogIntervalMs: 20,
      home: mkdtempSync(join(tmpdir(), 'agent-tunnel-watchdog-')),
    });
    await quiet(async () => {
      try {
        agent.connect();
        await until(() => statuses.includes('online'));
        await until(() => FakeRelay.sockets.length >= 2, 4_000);
      } finally {
        agent.disconnect();
      }
    });
    expect(FakeRelay.sockets[0]!.closedWith).toEqual({ code: 4000, reason: 'liveness timeout' });
  });

  test('pings keep the connection; a wall-clock jump (sleep/wake) forces a reconnect', async () => {
    FakeRelay.sockets = [];
    globalThis.WebSocket = FakeRelay as unknown as typeof WebSocket;
    let clock = Date.now();
    const statuses: TunnelAgentStatus[] = [];
    const agent = new TunnelAgent(loadConfig(TEST_CONFIG), new CapabilityRegistry(), { onStatus: (s) => statuses.push(s) }, {
      livenessTimeoutMs: 10_000,
      watchdogIntervalMs: 20,
      now: () => clock,
      home: mkdtempSync(join(tmpdir(), 'agent-tunnel-watchdog-')),
    });
    await quiet(async () => {
      try {
        agent.connect();
        await until(() => statuses.includes('online'));
        FakeRelay.sockets[0]!.deliverSigned({ jsonrpc: '2.0', method: 'tunnel.ping', params: {} });
        await until(() => FakeRelay.sockets[0]!.notifications('tunnel.pong').length === 1);
        await Bun.sleep(100);
        expect(FakeRelay.sockets).toHaveLength(1);
        clock += 60_000; // the machine slept for a minute
        await until(() => FakeRelay.sockets.length >= 2, 4_000);
      } finally {
        agent.disconnect();
      }
    });
    expect(FakeRelay.sockets[0]!.closedWith?.code).toBe(4000);
  });

  test('after a sleep the agent reconnects at once, whatever backoff it had built up before', async () => {
    FakeRelay.sockets = [];
    globalThis.WebSocket = FakeRelay as unknown as typeof WebSocket;
    let clock = Date.now();
    const statuses: TunnelAgentStatus[] = [];
    const agent = new TunnelAgent(loadConfig(TEST_CONFIG), new CapabilityRegistry(), { onStatus: (s) => statuses.push(s) }, {
      livenessTimeoutMs: 10_000,
      watchdogIntervalMs: 20,
      now: () => clock,
      home: mkdtempSync(join(tmpdir(), 'agent-tunnel-watchdog-')),
    });
    await quiet(async () => {
      try {
        agent.connect();
        await until(() => statuses.includes('online'));
        // Flapping before the sleep left the backoff at its 30 s cap.
        (agent as unknown as { reconnectAttempts: number }).reconnectAttempts = 12;
        clock += 120_000;
        await until(() => FakeRelay.sockets.length >= 2, 2_000);
      } finally {
        agent.disconnect();
      }
    });
  });
});
