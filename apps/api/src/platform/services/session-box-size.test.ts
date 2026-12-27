import { describe, expect, test } from 'bun:test';

import { currentSessionSize, decideSessionResize, resizedSizeOf, sessionBoxSize, sessionSizeOf } from './session-box-size';

const image = { cpu: 2, memoryGb: 4, diskGb: 20 };

describe('the size a session box is created at', () => {
  test('nothing asked: the image size (no resource spec on the create)', () => {
    expect(sessionBoxSize(image, null)).toBeNull();
    expect(sessionBoxSize(image, {})).toBeNull();
  });

  test('a bigger size asked: the image size raised to it, field by field', () => {
    expect(sessionBoxSize(image, { cpu: 6, memoryGb: 12, diskGb: 40 })).toEqual({ cpu: 6, memoryGb: 12, diskGb: 40 });
    expect(sessionBoxSize(image, { memoryGb: 16 })).toEqual({ cpu: 2, memoryGb: 16, diskGb: 20 });
  });

  test('never below the image: Platinum refuses a box under its template', () => {
    expect(sessionBoxSize(image, { cpu: 1, memoryGb: 2, diskGb: 8 })).toBeNull();
    expect(sessionBoxSize({ cpu: 6, memoryGb: 12, diskGb: 40 }, { memoryGb: 8 })).toBeNull();
  });

  test('an image without a recorded size counts as the platform default 2 vCPU / 4 GB / 20 GB', () => {
    expect(sessionBoxSize(null, { memoryGb: 4 })).toBeNull();
    expect(sessionBoxSize(undefined, { memoryGb: 12 })).toEqual({ cpu: 2, memoryGb: 12, diskGb: 20 });
  });
});

describe('a size saved on the session row', () => {
  test('reads metadata.size, whole positive numbers only', () => {
    expect(sessionSizeOf({ size: { cpu: 8, memoryGb: 16, diskGb: 60 } })).toEqual({ cpu: 8, memoryGb: 16, diskGb: 60 });
    expect(sessionSizeOf({ size: { memoryGb: 16 } })).toEqual({ memoryGb: 16 });
    expect(sessionSizeOf({ size: { cpu: -1, memoryGb: 'x' } })).toBeNull();
    expect(sessionSizeOf({})).toBeNull();
    expect(sessionSizeOf(null)).toBeNull();
  });
});

describe('the size a running session has now', () => {
  test('a box billed at a size: that size, the real one (a saved size can sit below the image)', () => {
    expect(currentSessionSize({ billed: { cpu: 4, memoryGb: 8, diskGb: 40 }, saved: { cpu: 2 } })).toEqual({ cpu: 4, memoryGb: 8, diskGb: 40 });
  });

  test('no billed box: the saved size over the fallback over 2 vCPU / 4 GB / 20 GB', () => {
    expect(currentSessionSize({ saved: { memoryGb: 16 }, fallback: { cpu: 4 } })).toEqual({ cpu: 4, memoryGb: 16, diskGb: 20 });
    expect(currentSessionSize({})).toEqual({ cpu: 2, memoryGb: 4, diskGb: 20 });
  });
});

describe('a resize request', () => {
  const current = { cpu: 2, memoryGb: 4, diskGb: 20 };
  const person = { kind: 'person' as const };
  const agent = { kind: 'agent' as const, sessionId: 'S1' };

  test('replaces the asked fields and keeps the rest', () => {
    expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request: { memoryGb: 16 } })).toEqual({
      ok: true,
      size: { cpu: 2, memoryGb: 16, diskGb: 20 },
      changed: true,
    });
  });

  test('the same size: no change, nothing restarts', () => {
    expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request: { cpu: 2 } })).toEqual({
      ok: true,
      size: current,
      changed: false,
    });
  });

  test('a session token resizes only its own session', () => {
    const decision = decideSessionResize({ sessionId: 'S2', caller: agent, current, request: { memoryGb: 8 } });
    expect(decision).toMatchObject({ ok: false, status: 403, code: 'session_token_other_session' });
    expect(decideSessionResize({ sessionId: 'S1', caller: agent, current, request: { memoryGb: 8 } })).toMatchObject({ ok: true });
  });

  test('an agent stops at 8 vCPU / 16 GB / 100 GB; a person may go to the Platinum maximum', () => {
    expect(decideSessionResize({ sessionId: 'S1', caller: agent, current, request: { cpu: 8, memoryGb: 16 } })).toMatchObject({ ok: true });
    const over = decideSessionResize({ sessionId: 'S1', caller: agent, current, request: { memoryGb: 24 } });
    expect(over).toMatchObject({ ok: false, status: 403, code: 'session_size_over_cap' });
    expect(over.ok ? '' : over.error).toContain('A person');
    expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request: { cpu: 16, memoryGb: 32, diskGb: 100 } })).toMatchObject({
      ok: true,
      size: { cpu: 16, memoryGb: 32, diskGb: 100 },
    });
  });

  test('the cap is the workspace default environment when that is larger', () => {
    const workspaceDefault = { cpu: 12, memoryGb: 24 };
    expect(decideSessionResize({ sessionId: 'S1', caller: agent, current, request: { cpu: 12, memoryGb: 24 }, workspaceDefault })).toMatchObject({ ok: true });
    expect(decideSessionResize({ sessionId: 'S1', caller: agent, current, request: { cpu: 13 }, workspaceDefault })).toMatchObject({
      code: 'session_size_over_cap',
    });
  });

  test('an agent cap never counts a field the request did not name', () => {
    const big = { cpu: 12, memoryGb: 24, diskGb: 20 };
    expect(decideSessionResize({ sessionId: 'S1', caller: agent, current: big, request: { diskGb: 40 } })).toMatchObject({
      ok: true,
      size: { cpu: 12, memoryGb: 24, diskGb: 40 },
    });
  });

  test('over the Platinum maximum: 400 for anyone', () => {
    expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request: { memoryGb: 64 } })).toMatchObject({
      ok: false,
      status: 400,
      code: 'session_size_over_max',
    });
  });

  test('whole numbers of at least 1, and at least one field', () => {
    for (const request of [{}, { cpu: 0 }, { memoryGb: 1.5 }, { diskGb: -4 }]) {
      expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request })).toMatchObject({
        ok: false,
        status: 400,
        code: 'invalid_session_size',
      });
    }
  });

  test('the disk only grows', () => {
    expect(decideSessionResize({ sessionId: 'S1', caller: person, current, request: { diskGb: 10 } })).toMatchObject({
      ok: false,
      status: 400,
      code: 'disk_shrink_unsupported',
    });
  });
});

describe('the size a resize left for the next bill', () => {
  test('reads metadata.resizedSize when all three fields are whole positive numbers', () => {
    expect(resizedSizeOf({ resizedSize: { cpu: 8, memoryGb: 16, diskGb: 40 } })).toEqual({ cpu: 8, memoryGb: 16, diskGb: 40 });
    expect(resizedSizeOf({ resizedSize: { cpu: 8 } })).toBeNull();
    expect(resizedSizeOf({})).toBeNull();
  });
});
