import { describe, expect, test } from 'bun:test';
import {
  COMPUTER_LINK_MAX_FRAME,
  COMPUTER_LINK_MAX_IO,
  ComputerFrameKind,
  computerRequestTimeoutMs,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerHello,
  parseComputerForwarded,
  parseComputerLinkOpen,
  parseComputerPorts,
  parseComputerStreamOpen,
  parseComputerRequest,
  parseComputerResponse,
} from '../computer-link';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('frames', () => {
  test('a frame round-trips its kind, id and body', () => {
    const frame = decodeComputerFrame(encodeComputerFrame(ComputerFrameKind.REQUEST, 0xfffffffe, bytes('abc')));
    expect(frame?.kind).toBe(ComputerFrameKind.REQUEST);
    expect(frame?.id).toBe(0xfffffffe);
    expect(new TextDecoder().decode(frame!.body)).toBe('abc');
  });

  test('a frame inside a larger buffer decodes from its own offset', () => {
    const inner = encodeComputerFrame(ComputerFrameKind.PING, 7);
    const outer = new Uint8Array(inner.byteLength + 3);
    outer.set(inner, 3);
    expect(decodeComputerFrame(outer.subarray(3))).toEqual({ kind: ComputerFrameKind.PING, id: 7, body: new Uint8Array(0) });
  });

  test('a short, oversized or unknown frame is refused', () => {
    expect(decodeComputerFrame(new Uint8Array(4))).toBeNull();
    expect(decodeComputerFrame(new Uint8Array(COMPUTER_LINK_MAX_FRAME + 1))).toBeNull();
    expect(decodeComputerFrame(encodeComputerFrame(99 as ComputerFrameKind, 1))).toBeNull();
    expect(decodeComputerFrame(encodeComputerFrame(0 as ComputerFrameKind, 1))).toBeNull();
  });

  test('an id outside u32 is a programming error', () => {
    expect(() => encodeComputerFrame(ComputerFrameKind.PING, -1)).toThrow(RangeError);
    expect(() => encodeComputerFrame(ComputerFrameKind.PING, 2 ** 32)).toThrow(RangeError);
  });
});

describe('messages', () => {
  test('JSON and bytes round-trip, the bytes byte-exact', () => {
    const data = new Uint8Array([0, 255, 0x1b, 0x80, 10]);
    const decoded = decodeComputerMessage(encodeComputerMessage({ op: 'fs.pwrite', path: '/a', offset: 3 }, data));
    expect(decoded?.json).toEqual({ op: 'fs.pwrite', path: '/a', offset: 3 });
    expect([...decoded!.bytes]).toEqual([...data]);
  });

  test('a truncated length, a length past the end or bad JSON is refused', () => {
    expect(decodeComputerMessage(new Uint8Array(3))).toBeNull();
    const message = encodeComputerMessage({ a: 1 });
    new DataView(message.buffer).setUint32(0, 9999, false);
    expect(decodeComputerMessage(message)).toBeNull();
    const bad = new Uint8Array(6);
    new DataView(bad.buffer).setUint32(0, 2, false);
    bad.set(bytes('{x'), 4);
    expect(decodeComputerMessage(bad)).toBeNull();
  });
});

describe('hello', () => {
  const hello = {
    v: 1,
    os: 'macos',
    hostname: 'laptop',
    user: 'ada',
    home: '/Users/ada',
    mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
    readOnly: false,
    clipboard: true,
    open: true,
    notify: true,
    agentVersion: '0.2.0',
  };

  test('a valid hello parses to the same value', () => {
    expect(parseComputerHello(hello)).toEqual(hello as never);
  });

  test('a wrong version, os, relative map path or missing flag is refused', () => {
    expect(parseComputerHello({ ...hello, v: 2 })).toBeNull();
    expect(parseComputerHello({ ...hello, os: 'beos' })).toBeNull();
    expect(parseComputerHello({ ...hello, mapPaths: ['Users'] })).toBeNull();
    const { clipboard: _clipboard, ...noClipboard } = hello;
    expect(parseComputerHello(noClipboard)).toBeNull();
  });
});

describe('requests', () => {
  test('each operation parses with its fields', () => {
    const rows: unknown[] = [
      { op: 'fs.lstat', path: '/Users/ada' },
      { op: 'fs.readdir', path: '/Users/ada' },
      { op: 'fs.readlink', path: '/Users/ada/l' },
      { op: 'fs.pread', path: '/Users/ada/a.png', offset: 0, length: COMPUTER_LINK_MAX_IO },
      { op: 'fs.pwrite', path: '/Users/ada/a.txt', offset: 10 },
      { op: 'fs.create', path: '/Users/ada/b.txt', mode: 0o644, exclusive: true },
      { op: 'fs.truncate', path: '/Users/ada/b.txt', size: 0 },
      { op: 'fs.utimes', path: '/Users/ada/b.txt', atimeMs: 1, mtimeMs: 2 },
      { op: 'fs.mkdir', path: '/Users/ada/d', mode: 0o755 },
      { op: 'fs.unlink', path: '/Users/ada/b.txt' },
      { op: 'fs.rmdir', path: '/Users/ada/d' },
      { op: 'fs.rename', from: '/Users/ada/a', to: '/Users/ada/b' },
      { op: 'clipboard.targets' },
      { op: 'clipboard.read', type: 'image/png' },
      { op: 'clipboard.write', text: 'hi' },
      { op: 'open', url: 'https://example.com' },
      { op: 'notify', title: 't', body: 'b' },
    ];
    for (const row of rows) expect(parseComputerRequest(row)).toEqual(row as never);
  });

  test('a clipboard write carries text, or an image as the request bytes', () => {
    expect(parseComputerRequest({ op: 'clipboard.write', text: 'hi' })).toEqual({ op: 'clipboard.write', text: 'hi' });
    expect(parseComputerRequest({ op: 'clipboard.write', text: '', type: 'image/png' })).toEqual({
      op: 'clipboard.write',
      text: '',
      type: 'image/png',
    });
    expect(parseComputerRequest({ op: 'clipboard.write', text: '', type: 'image/gif' })).toBeNull();
  });

  test('a relative path, a NUL byte, an oversized read or another URL scheme is refused', () => {
    expect(parseComputerRequest({ op: 'fs.lstat', path: 'Users/ada' })).toBeNull();
    expect(parseComputerRequest({ op: 'fs.lstat', path: '/Users/a\0b' })).toBeNull();
    expect(parseComputerRequest({ op: 'fs.pread', path: '/a', offset: 0, length: COMPUTER_LINK_MAX_IO + 1 })).toBeNull();
    expect(parseComputerRequest({ op: 'fs.pread', path: '/a', offset: -1, length: 1 })).toBeNull();
    expect(parseComputerRequest({ op: 'open', url: 'file:///etc/passwd' })).toBeNull();
    expect(parseComputerRequest({ op: 'open', url: 'javascript:alert(1)' })).toBeNull();
    expect(parseComputerRequest({ op: 'fs.mkdir', path: '/a', mode: 0o10000 })).toBeNull();
    expect(parseComputerRequest({ op: 'shell.exec', command: 'ls' })).toBeNull();
  });

  test('data moves get the longer timeout', () => {
    expect(computerRequestTimeoutMs('fs.pread')).toBe(20_000);
    expect(computerRequestTimeoutMs('fs.lstat')).toBe(10_000);
    expect(computerRequestTimeoutMs('clipboard.read')).toBe(15_000);
  });
});

describe('responses', () => {
  test('a result and an error parse; a refused error keeps the flag', () => {
    expect(parseComputerResponse({ ok: true, result: { written: 3 } })).toEqual({ ok: true, result: { written: 3 } });
    expect(parseComputerResponse({ ok: false, error: { code: 'EACCES', message: 'no', refused: true } })).toEqual({
      ok: false,
      error: { code: 'EACCES', message: 'no', refused: true },
    });
  });

  test('an unknown error code or a result that is not an object is refused', () => {
    expect(parseComputerResponse({ ok: false, error: { code: 'EWHATEVER', message: 'x' } })).toBeNull();
    expect(parseComputerResponse({ ok: true, result: 3 })).toBeNull();
  });
});

describe('computer.link params', () => {
  const open = {
    sessionId: 'ad245c08-bc52-4b26-b36a-9944a998ea51',
    projectId: '471f521d-892a-4991-aca8-f13caf490ec7',
    runtimeUrl: 'https://api.example.test/v1/p/sbx_01ABC/8000',
    ticket: 'A'.repeat(43),
  };

  test('valid params parse', () => {
    expect(parseComputerLinkOpen(open)).toEqual(open);
  });

  test('a session id with a slash or a runtime URL that is not http is refused', () => {
    expect(parseComputerLinkOpen({ ...open, sessionId: '../x' })).toBeNull();
    expect(parseComputerLinkOpen({ ...open, runtimeUrl: 'file:///x' })).toBeNull();
    expect(parseComputerLinkOpen({ ...open, runtimeUrl: 'not a url' })).toBeNull();
    expect(parseComputerLinkOpen({ ...open, ticket: 'short' })).toBeNull();
  });
});

describe('ports and streams', () => {
  test('the stream frame kinds decode', () => {
    for (const kind of [
      ComputerFrameKind.PORTS,
      ComputerFrameKind.STREAM_OPEN,
      ComputerFrameKind.STREAM_DATA,
      ComputerFrameKind.STREAM_END,
      ComputerFrameKind.STREAM_RESET,
      ComputerFrameKind.STREAM_WINDOW,
      ComputerFrameKind.FORWARDED,
    ]) {
      expect(decodeComputerFrame(encodeComputerFrame(kind, 3))?.kind).toBe(kind);
    }
    expect(decodeComputerFrame(encodeComputerFrame(14 as ComputerFrameKind, 3))).toBeNull();
  });

  test('a ports list parses and keeps name and command; a bad port refuses the list', () => {
    expect(parseComputerPorts({ ports: [{ port: 3000, name: 'node', cmd: 'next dev' }, { port: 5432 }] })).toEqual({
      ports: [{ port: 3000, name: 'node', cmd: 'next dev' }, { port: 5432 }],
    });
    expect(parseComputerPorts({ ports: [{ port: 70000 }] })).toBeNull();
    expect(parseComputerPorts({ ports: [{ port: 3000.5 }] })).toBeNull();
    expect(parseComputerPorts({})).toBeNull();
  });

  test('a forwarded map and a stream open parse', () => {
    expect(parseComputerForwarded({ forwarded: [{ port: 3000, local: 3001 }] })).toEqual({ forwarded: [{ port: 3000, local: 3001 }] });
    expect(parseComputerForwarded({ forwarded: [{ port: 3000 }] })).toBeNull();
    expect(parseComputerStreamOpen({ port: 5432 })).toEqual({ port: 5432 });
    expect(parseComputerStreamOpen({ port: 0 })).toBeNull();
  });
});
