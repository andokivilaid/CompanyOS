import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TunnelAgent } from '../agent';
import { writeAccess, accessRequestPath } from '../access';
import { createEnabledCapabilityRegistry } from '../capabilities/enabled-registry';
import type { TunnelConfig } from '../config';
import { signMessage } from '../../shared/crypto';
import { capabilityForMethod, operationForMethod } from '../../shared/permissions';
import {
  COMPUTER_LINK_RPC_METHOD,
  COMPUTER_LINK_TICKET_HEADER,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
} from '../../shared/computer-link';
import type { ComputerSystem } from './answer';
import type { LinkSocketLike } from './client';
import { ComputerLinks, createComputerLinkHandler, readComputerLinks } from './links';

const RealWebSocket = globalThis.WebSocket;
const homes: string[] = [];
const managers: ComputerLinks[] = [];
afterEach(() => {
  globalThis.WebSocket = RealWebSocket;
  for (const links of managers.splice(0)) links.closeAll('test over');
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'computer-links-')));
  homes.push(home);
  return home;
}

const TICKET = 'A'.repeat(43);
const TICKET_2 = 'B'.repeat(43);
const API = 'http://127.0.0.1:9';

function config(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
  return {
    token: 'kortix_tnl_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    tunnelId: '00000000-0000-4000-8000-000000000001',
    apiUrl: `${API}/v1/tunnel`,
    wsPath: '/ws',
    maxFileSize: 1024,
    allowedPaths: [],
    allowedCommands: [],
    blockedCommands: [],
    blockedPaths: [],
    workingDir: '/',
    shellTimeout: 1000,
    shellMaxTimeout: 1000,
    shellMaxOutputSize: 1024,
    shellEnvPassthrough: [],
    enabledCapabilities: ['filesystem', 'shell', 'desktop'],
    ...overrides,
  };
}

class FakeLinkSocket implements LinkSocketLike {
  static made: FakeLinkSocket[] = [];
  binaryType = 'blob';
  readyState = 0;
  sent: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Array<(event: any) => void>>();
  constructor(readonly url: string, readonly headers: Record<string, string>) {
    FakeLinkSocket.made.push(this);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  request(id: number, json: unknown) {
    const frame = encodeComputerFrame(ComputerFrameKind.REQUEST, id, encodeComputerMessage(json));
    this.emit('message', { data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
  }
  frames() {
    return this.sent.map((f) => decodeComputerFrame(f)!);
  }
}

function fakeSystem() {
  const launched: Array<{ command: string; args: string[] }> = [];
  const system: ComputerSystem = {
    env: {},
    has: () => true,
    run: async () => ({ code: 0, stdout: new Uint8Array() }),
    launch: (command, args) => void launched.push({ command, args }),
  };
  return { system, launched };
}

function manager(home: string, extra: Partial<ConstructorParameters<typeof ComputerLinks>[0]> = {}) {
  FakeLinkSocket.made = [];
  const computerHome = join(home, 'computer');
  mkdirSync(computerHome, { recursive: true });
  const { system, launched } = fakeSystem();
  const lines: string[] = [];
  const links = new ComputerLinks({
    config: config(),
    home,
    computerHome,
    platform: 'darwin',
    tmpDir: join(home, 'tmp'),
    user: 'ada',
    hostname: 'Ada’s MacBook',
    system,
    openSocket: (url, headers) => new FakeLinkSocket(url, headers),
    probeStatus: async () => 502,
    log: (line) => lines.push(line),
    ...extra,
  });
  managers.push(links);
  return { links, launched, lines, computerHome };
}

const open = (sessionId: string, ticket = TICKET, sessionTitle = 'Fix the login bug') => ({
  sessionId,
  projectId: 'prj_1',
  runtimeUrl: `${API}/v1/p/ext-${sessionId}/8000`,
  ticket,
  sessionTitle,
});
const FS_PERMISSION = { permissionId: 'perm-fs', capability: 'filesystem', scope: {} };

// ── The method contract ─────────────────────────────────────────────────────

describe('the computer.link method', () => {
  test('is a filesystem method on both sides, and a read for a scoped grant', () => {
    expect(COMPUTER_LINK_RPC_METHOD).toBe('computer.link');
    expect(capabilityForMethod('computer.link')).toBe('filesystem');
    expect(operationForMethod('computer.link')).toBe('read');
  });

  test('answers { linking: true } at once and starts one link per session', async () => {
    const home = tempHome();
    const { links } = manager(home);
    const handler = createComputerLinkHandler(config(), links);
    expect(await handler({ ...open('ses_1'), permissionId: 'perm-fs', __permission: FS_PERMISSION })).toEqual({ linking: true });
    expect(FakeLinkSocket.made).toHaveLength(1);
    expect(FakeLinkSocket.made[0]).toMatchObject({
      url: 'ws://127.0.0.1:9/v1/p/ext-ses_1/8000/kortix/link',
      headers: { [COMPUTER_LINK_TICKET_HEADER]: TICKET },
    });
    expect(links.list().map((l) => l.sessionId)).toEqual(['ses_1']);
  });

  test('a second call for the same session replaces the ticket and redials at once (idempotent)', async () => {
    const home = tempHome();
    const { links } = manager(home);
    const handler = createComputerLinkHandler(config(), links);
    await handler({ ...open('ses_1'), __permission: FS_PERMISSION });
    FakeLinkSocket.made[0]!.open();
    await handler({ ...open('ses_1', TICKET_2), __permission: FS_PERMISSION });
    expect(links.list()).toHaveLength(1);
    expect(FakeLinkSocket.made).toHaveLength(2);
    expect(FakeLinkSocket.made[0]!.closedWith?.code).toBe(1000);
    expect(FakeLinkSocket.made[1]).toMatchObject({
      url: 'ws://127.0.0.1:9/v1/p/ext-ses_1/8000/kortix/link',
      headers: { [COMPUTER_LINK_TICKET_HEADER]: TICKET_2 },
    });
  });

  test('a runtime URL on another origin is dialed on this computer\'s own API: only the sandbox path is taken', async () => {
    const home = tempHome();
    const { links } = manager(home);
    const handler = createComputerLinkHandler(config(), links);
    await handler({ ...open('ses_1'), runtimeUrl: 'https://tunnel.example.com/v1/p/ext-9/8000', __permission: FS_PERMISSION });
    expect(FakeLinkSocket.made).toHaveLength(1);
    expect(FakeLinkSocket.made[0]).toMatchObject({
      url: 'ws://127.0.0.1:9/v1/p/ext-9/8000/kortix/link',
      headers: { [COMPUTER_LINK_TICKET_HEADER]: TICKET },
    });
  });

  test('a runtime URL that does not name a session sandbox, or bad params, is invalid params', async () => {
    const home = tempHome();
    const { links } = manager(home);
    const handler = createComputerLinkHandler(config(), links);
    for (const params of [
      { ...open('ses_1'), runtimeUrl: 'https://api.example.com/v1/projects/x' },
      { ...open('ses_1'), runtimeUrl: 'https://api.example.com/v1/p/x/9000' },
      { ...open('ses_1'), runtimeUrl: 'https://api.example.com/v1/p/x/8000/kortix/pty' },
      { ...open('ses_1'), ticket: 'short' },
      { ...open('ses_1'), sessionId: '../etc' },
      {},
    ]) {
      await expect(handler({ ...params, __permission: FS_PERMISSION })).rejects.toThrow(/^Invalid params:/);
    }
    expect(FakeLinkSocket.made).toHaveLength(0);
  });

  test('without a filesystem permission the handler refuses', async () => {
    const home = tempHome();
    const { links } = manager(home);
    const handler = createComputerLinkHandler(config(), links);
    await expect(handler({ ...open('ses_1'), __permission: { capability: 'shell', scope: {} } })).rejects.toThrow(/filesystem permission/);
  });
});

// ── Through the agent: permissions and access ───────────────────────────────

const SIGNING_KEY = 'test-signing-key';

class FakeRelay extends EventTarget {
  static OPEN = 1;
  static sockets: FakeRelay[] = [];
  readyState = 1;
  sent: any[] = [];
  private nonce = 0;
  constructor(_url: URL) {
    super();
    FakeRelay.sockets.push(this);
    setTimeout(() => this.dispatchEvent(new Event('open')), 1);
  }
  send(raw: string) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.type === 'auth') this.deliverRaw({ type: 'auth_ok', signingKey: SIGNING_KEY });
  }
  close() {
    this.readyState = 3;
  }
  deliverRaw(msg: unknown) {
    setTimeout(() => this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(msg) })), 1);
  }
  deliverSigned(msg: Record<string, unknown>) {
    const nonce = ++this.nonce;
    this.deliverRaw({ ...msg, _sig: signMessage(SIGNING_KEY, JSON.stringify(msg), nonce), _nonce: nonce });
  }
  responses(id: string) {
    return this.sent.filter((m) => m.id === id);
  }
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(5);
  }
}

async function withAgent(home: string, run: (relay: FakeRelay, links: ComputerLinks) => Promise<void>) {
  FakeRelay.sockets = [];
  globalThis.WebSocket = FakeRelay as unknown as typeof WebSocket;
  const { links } = manager(home);
  const cfg = config();
  const registry = createEnabledCapabilityRegistry(cfg, () => null, {}, links);
  const agent = new TunnelAgent(
    cfg,
    registry,
    { onWake: () => links.wake(), onPermissionsChanged: (granted, fileGrants) => links.revalidate(granted, fileGrants) },
    { home, accessHoldMs: 200, watchdogIntervalMs: 20 },
  );
  const originalWrite = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    agent.connect();
    await until(() => FakeRelay.sockets[0]?.sent.some((m) => m.type === 'auth') === true);
    const relay = FakeRelay.sockets[0]!;
    relay.deliverSigned({
      jsonrpc: '2.0',
      method: 'tunnel.permissions.sync',
      params: {
        permissions: [
          { permissionId: 'perm-fs', capability: 'filesystem', scope: {} },
          { permissionId: 'perm-shell', capability: 'shell', scope: {} },
        ],
      },
    });
    await Bun.sleep(20);
    await run(relay, links);
  } finally {
    agent.disconnect();
    process.stdout.write = originalWrite;
  }
}

const call = (relay: FakeRelay, id: string, permissionId = 'perm-fs', params: Record<string, unknown> = open('ses_1')) =>
  relay.deliverSigned({ jsonrpc: '2.0', id, method: 'computer.link', params: { ...params, permissionId } });

describe('computer.link through the agent', () => {
  test('a filesystem grant links; a shell grant is refused by the guard', async () => {
    const home = tempHome();
    writeAccess({ mode: 'always', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    await withAgent(home, async (relay, links) => {
      call(relay, 'r1');
      await until(() => relay.responses('r1').length === 1);
      expect(relay.responses('r1')[0].result).toEqual({ linking: true });
      expect(links.list().map((l) => l.sessionId)).toEqual(['ses_1']);
      call(relay, 'r2', 'perm-shell', open('ses_2'));
      await until(() => relay.responses('r2').length === 1);
      expect(relay.responses('r2')[0].error.code).toBe(-32000);
      expect(links.list()).toHaveLength(1);
    });
  });

  test('access off refuses with -32012 and links nothing', async () => {
    const home = tempHome();
    writeAccess({ mode: 'off', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    await withAgent(home, async (relay, links) => {
      call(relay, 'r1');
      await until(() => relay.responses('r1').length === 1);
      expect(relay.responses('r1')[0].error.code).toBe(-32012);
      expect(links.list()).toHaveLength(0);
    });
  });

  test('ask holds the call and writes the request for the owner; no answer is -32010', async () => {
    const home = tempHome();
    writeAccess({ mode: 'ask', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    await withAgent(home, async (relay, links) => {
      call(relay, 'r1');
      await until(() => Bun.file(accessRequestPath(home)).size > 0);
      expect(await Bun.file(accessRequestPath(home)).json()).toMatchObject({ capability: 'filesystem', method: 'computer.link' });
      await until(() => relay.responses('r1').length === 1);
      expect(relay.responses('r1')[0].error.code).toBe(-32010);
      expect(links.list()).toHaveLength(0);
    });
  });

  test('a runtime URL that names no sandbox, through the agent, is a -32003 invalid params error', async () => {
    const home = tempHome();
    writeAccess({ mode: 'always', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    await withAgent(home, async (relay) => {
      call(relay, 'r1', 'perm-fs', { ...open('ses_1'), runtimeUrl: 'https://evil.example.com/v1/projects/x' });
      await until(() => relay.responses('r1').length === 1);
      expect(relay.responses('r1')[0].error).toMatchObject({ code: -32003 });
      expect(relay.responses('r1')[0].error.message).toStartWith('Invalid params:');
    });
  });

  test('a revoked filesystem grant closes the link', async () => {
    const home = tempHome();
    writeAccess({ mode: 'always', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    await withAgent(home, async (relay, links) => {
      call(relay, 'r1');
      await until(() => links.list().length === 1);
      relay.deliverSigned({ jsonrpc: '2.0', method: 'tunnel.permission.revoked', params: { permissionId: 'perm-fs' } });
      await until(() => links.list().length === 0);
    });
  });
});

// ── Hello, visibility, access while linked ──────────────────────────────────

describe('the links manager', () => {
  test('the hello names this computer and its settings', async () => {
    const home = tempHome();
    const { links, computerHome } = manager(home, { config: config({ enabledCapabilities: ['filesystem'] }) });
    links.open(open('ses_1'), { permissionId: 'p', capability: 'filesystem', scope: { operations: ['read', 'list'] } });
    FakeLinkSocket.made[0]!.open();
    const hello = JSON.parse(new TextDecoder().decode(FakeLinkSocket.made[0]!.frames()[0]!.body));
    expect(hello).toMatchObject({
      os: 'macos',
      hostname: 'Ada’s MacBook',
      user: 'ada',
      home: computerHome,
      mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
      readOnly: true,
      clipboard: false,
      open: false,
      notify: false,
    });
    expect(FakeLinkSocket.made[0]!.headers['X-Tunnel-Id']).toBe('00000000-0000-4000-8000-000000000001');
    expect(FakeLinkSocket.made[0]!.headers['User-Agent']).toStartWith('kortix-agent-tunnel/');
  });

  test('the link takes every file grant of this computer: separate read and write grants are not read only', async () => {
    const home = tempHome();
    const { links } = manager(home, { config: config({ enabledCapabilities: ['filesystem'] }) });
    const read = { permissionId: 'r', capability: 'filesystem', scope: { operations: ['read', 'list'] } };
    const write = { permissionId: 'w', capability: 'filesystem', scope: { operations: ['write'] } };
    links.revalidate(() => true, [read, write]);
    // The API names one grant on the call: the read one.
    links.open(open('ses_1'), read);
    FakeLinkSocket.made[0]!.open();
    const hello = JSON.parse(new TextDecoder().decode(FakeLinkSocket.made[0]!.frames()[0]!.body));
    expect(hello.readOnly).toBe(false);
  });

  test('a link logs its open and close, status lists it, and nothing notifies', () => {
    const home = tempHome();
    const { links, launched, lines } = manager(home);
    links.open(open('ses_1'), FS_PERMISSION);
    links.open(open('ses_1', TICKET_2), FS_PERMISSION);
    expect(lines.some((line) => line.includes('Fix the login bug') && line.includes('127.0.0.1:9') && /open/i.test(line))).toBe(true);

    const listed = readComputerLinks(home);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionId: 'ses_1', projectId: 'prj_1', sessionTitle: 'Fix the login bug', state: 'connecting' });
    expect(Number.isNaN(Date.parse(listed[0]!.since))).toBe(false);

    links.close('ses_1', 'test');
    expect(lines.some((line) => /closed/i.test(line) && line.includes('test'))).toBe(true);
    expect(readComputerLinks(home)).toEqual([]);
    expect(launched).toEqual([]);
  });

  test('access turned off while linked: the next request is refused and the link stops', async () => {
    const home = tempHome();
    writeAccess({ mode: 'always', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    const { links } = manager(home);
    links.open(open('ses_1'), FS_PERMISSION);
    const socket = FakeLinkSocket.made[0]!;
    socket.open();
    writeAccess({ mode: 'off', grantedUntil: null, deniedUntil: null, keepAwake: false }, home);
    socket.request(1, { op: 'fs.lstat', path: '/' });
    await until(() => socket.frames().some((f) => f.kind === ComputerFrameKind.RESPONSE));
    const response = socket.frames().find((f) => f.kind === ComputerFrameKind.RESPONSE)!;
    expect(decodeComputerMessage(response.body)!.json).toMatchObject({ ok: false, error: { code: 'EACCES', refused: true } });
    expect(links.list()).toHaveLength(0);
  });

  test('an agent script that sits above the home folder does not make the home read only', async () => {
    const home = tempHome();
    const argv1 = process.argv[1];
    process.argv[1] = join(home, 'agent-cli.js'); // the computer home is `<home>/computer`, below the script
    try {
      const { links, computerHome } = manager(home, { platform: 'linux', home: join(home, 'agent') });
      mkdirSync(join(computerHome, 'Desktop'));
      links.open(open('ses_1'), FS_PERMISSION);
      const socket = FakeLinkSocket.made[0]!;
      socket.open();
      socket.request(1, { op: 'fs.create', path: join(computerHome, 'Desktop', 'new.txt'), mode: 0o644, exclusive: true });
      await until(() => socket.frames().some((f) => f.kind === ComputerFrameKind.RESPONSE));
      const response = socket.frames().find((f) => f.kind === ComputerFrameKind.RESPONSE)!;
      expect(decodeComputerMessage(response.body)!.json).toMatchObject({ ok: true, result: { type: 'file' } });
    } finally {
      process.argv[1] = argv1!;
    }
  });

  test('a status file left by a dead process lists no links', async () => {
    const home = tempHome();
    await Bun.write(join(home, 'links.json'), JSON.stringify({ pid: 2 ** 22 + 12345, links: [{ sessionId: 'x', sessionTitle: '', since: new Date().toISOString(), state: 'linked' }] }));
    expect(readComputerLinks(home)).toEqual([]);
  });
});
