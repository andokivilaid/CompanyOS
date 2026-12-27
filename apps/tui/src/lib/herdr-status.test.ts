import { describe, expect, test } from 'bun:test';

import {
  type HerdrStatus,
  type SessionActivity,
  herdrReport,
  inHerdrTerminal,
  nextHerdrStatus,
  rendererWriter,
} from './herdr-status.ts';

const activity = (patch: Partial<SessionActivity> = {}): SessionActivity => ({
  sessionId: 's1',
  busy: false,
  asking: null,
  failed: false,
  ...patch,
});
const reported = (status: HerdrStatus, sessionId: string | null = 's1') => ({ status, sessionId });

describe('nextHerdrStatus', () => {
  test('no open session is idle', () => {
    expect(nextHerdrStatus(reported({ state: 'working' }), null)).toEqual({ state: 'idle' });
  });

  test('a running turn is working; an open question or permission is blocked with its kind', () => {
    const start = reported({ state: 'idle' });
    expect(nextHerdrStatus(start, activity({ busy: true }))).toEqual({ state: 'working' });
    expect(nextHerdrStatus(start, activity({ busy: true, asking: 'question' }))).toEqual({
      state: 'blocked',
      kind: 'question',
    });
    expect(nextHerdrStatus(start, activity({ asking: 'permission' }))).toEqual({
      state: 'blocked',
      kind: 'permission',
    });
  });

  test('a session that cannot start is error, even while it asks', () => {
    expect(
      nextHerdrStatus(reported({ state: 'idle' }), activity({ failed: true, asking: 'question' })),
    ).toEqual({ state: 'error' });
  });

  test('a turn that ends is done, and stays done until the next turn', () => {
    const done = nextHerdrStatus(reported({ state: 'working' }), activity());
    expect(done).toEqual({ state: 'done' });
    expect(nextHerdrStatus(reported(done), activity())).toEqual({ state: 'done' });
    expect(nextHerdrStatus(reported({ state: 'blocked', kind: 'question' }), activity())).toEqual({
      state: 'done',
    });
  });

  test('a session opened idle, or a switch to another session, is idle', () => {
    expect(nextHerdrStatus(reported({ state: 'idle' }), activity())).toEqual({ state: 'idle' });
    expect(nextHerdrStatus(reported({ state: 'working' }, 's0'), activity())).toEqual({
      state: 'idle',
    });
  });
});

describe('herdrReport', () => {
  test('writes OSC 7501 with state first and app=kortix', () => {
    expect(herdrReport({ state: 'working' })).toBe('\x1b]7501;state=working:app=kortix\x07');
    expect(herdrReport({ state: 'blocked', kind: 'permission' })).toBe(
      '\x1b]7501;state=blocked:kind=permission:app=kortix\x07',
    );
  });
});

describe('inHerdrTerminal', () => {
  test('only an hc terminal (HC_TERMINAL_ID set) gets reports', () => {
    expect(inHerdrTerminal({ HC_TERMINAL_ID: 't6f' })).toBe(true);
    expect(inHerdrTerminal({ HC_TERMINAL_ID: ' ' })).toBe(false);
    expect(inHerdrTerminal({})).toBe(false);
  });
});

describe('rendererWriter', () => {
  test("writes through the renderer's writeOut, bound to the renderer", () => {
    const written: string[] = [];
    const renderer = {
      out: written,
      writeOut(this: { out: string[] }, data: string) {
        this.out.push(data);
      },
    };
    rendererWriter(renderer)?.('x');
    expect(written).toEqual(['x']);
  });

  test('a renderer without writeOut writes nothing', () => {
    expect(rendererWriter({})).toBeNull();
    expect(rendererWriter(null)).toBeNull();
  });
});
