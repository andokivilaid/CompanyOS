import { describe, expect, test } from 'bun:test';

import { isTerminalConnectPath, isTerminalInputFrame } from './terminal-input';

describe('isTerminalInputFrame', () => {
  const rows: Array<[string, string | Uint8Array | ArrayBuffer, boolean]> = [
    ['a binary frame', new TextEncoder().encode('ls -la\r'), true],
    ['a binary frame as an ArrayBuffer', new Uint8Array([0x03]).buffer, true],
    ['an empty binary frame', new Uint8Array(0), true],
    ['plain text input', 'ls -la\r', true],
    ['an ack control message', '{"t":"ack","offset":5}', false],
    ['a ping control message', '{"t":"ping","n":1}', false],
    ['a resize control message', '{"t":"resize","cols":80,"rows":24}', false],
    ['a text frame with the control prefix and another type', '{"t":"input","data":"x"}', true],
    ['a text frame with the control prefix that is not JSON', '{"t":"ack', true],
    ['a typed JSON object with other key order', '{"offset":5,"t":"ack"}', true],
    ['a long paste that starts with {', `{"t":"ack","pad":"${'x'.repeat(300)}"}`, true],
    ['a long paste of JSON', `{${'"k":1,'.repeat(100)}"z":0}`, true],
  ];
  for (const [name, frame, expected] of rows) {
    test(`${name} is ${expected ? 'input' : 'not input'}`, () => {
      expect(isTerminalInputFrame(frame)).toBe(expected);
    });
  }

  test('a control message at the length bound is still parsed', () => {
    const base = '{"t":"ack","offset":}';
    const control = `{"t":"ack","offset":${'1'.repeat(255 - base.length)}}`;
    expect(control.length).toBe(255);
    expect(isTerminalInputFrame(control)).toBe(false);
    expect(isTerminalInputFrame(`{"t":"ack","offset":${'1'.repeat(256 - base.length)}}`)).toBe(true);
  });
});

describe('isTerminalConnectPath', () => {
  test('the daemon PTY connect paths match', () => {
    expect(isTerminalConnectPath('/kortix/pty/kpty_1/connect')).toBe(true);
    expect(isTerminalConnectPath('/kortix/pty/connect')).toBe(true);
  });

  test('no other socket path matches', () => {
    for (const path of [
      '/kortix/pty',
      '/kortix/pty/kpty_1',
      '/kortix/pty/kpty_1/connect/extra',
      '/kortix/pty/a/b/connect',
      '/app/kortix/pty/kpty_1/connect',
      '/kortix/runtime/events',
      '/_next/webpack-hmr',
      '/',
      undefined,
    ]) {
      expect(isTerminalConnectPath(path)).toBe(false);
    }
  });
});
