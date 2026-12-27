import { describe, expect, test } from 'bun:test';
import {
  SERVER_WORKING_SEND_GRACE_MS,
  SERVER_WORKING_VERDICT_MAX_MS,
  projectServerWorking,
  serverWorkingExpiryAtMs,
  serverWorkingVerdictFresh,
} from './working-server';

const NOW = 1_000_000;
const working = (state: 'working' | 'idle', extra: Record<string, unknown> = {}) => ({
  state,
  since: '2026-10-06T10:00:00.000Z',
  turn_token: state === 'working' ? 'tt_1' : null,
  pending_delivery: false,
  ...extra,
});

describe('projectServerWorking', () => {
  test('with no local receipt the server verdict decides, attributed to the server', () => {
    expect(projectServerWorking({ turns: [], working: working('working'), atMs: NOW - 10, optimistic: null, abort: null, nowMs: NOW })).toMatchObject({
      state: 'working',
      source: 'server',
      turnId: null,
      serverOpenTurnToken: 'tt_1',
    });
    expect(projectServerWorking({ turns: [], working: working('idle'), atMs: NOW - 10, optimistic: null, abort: null, nowMs: NOW })).toMatchObject({
      state: 'idle',
      source: 'server',
      serverOpenTurnToken: null,
    });
  });

  test('a connected verdict names its prompt, not the lifecycle token or another open turn', () => {
    const turns = [
      { turn_token: 'tt_other', message_id: 'msg_queued' },
      { turn_token: 'tt_1', message_id: 'msg_running' },
    ];
    expect(projectServerWorking({ working: working('working'), turns, atMs: NOW, optimistic: null, abort: null, nowMs: NOW })).toMatchObject({
      turnId: 'msg_running',
      serverOpenTurnToken: 'tt_1',
    });
    expect(projectServerWorking({ working: working('working'), turns: [{ turn_token: 'tt_1', message_id: null }], atMs: NOW, optimistic: null, abort: null, nowMs: NOW })).toMatchObject({
      turnId: null,
      serverOpenTurnToken: 'tt_1',
    });
  });

  test('pending delivery is working, flagged, and holds no turn token', () => {
    const projection = projectServerWorking({ turns: [],
      working: working('working', { turn_token: null, pending_delivery: true }),
      atMs: NOW,
      optimistic: null,
      abort: null,
      nowMs: NOW,
    });
    expect(projection).toMatchObject({ state: 'working', pendingDelivery: true, serverOpenTurnToken: null });
  });

  test('a send not yet seen by the server shows working until the server answers', () => {
    const receipt = { messageId: 'm1', atMs: NOW - 100, acceptedAtMs: null };
    expect(
      projectServerWorking({ turns: [], working: working('idle'), atMs: NOW, optimistic: receipt, abort: null, nowMs: NOW }),
    ).toMatchObject({ state: 'working', source: 'optimistic', turnId: 'm1', pendingDelivery: true });
  });

  test('a Stop on a turn still on its way reads idle and keeps that it is pending', () => {
    const abort = { atMs: NOW - 100, settledAtMs: null };
    expect(
      projectServerWorking({ turns: [], working: working('working', { pending_delivery: true }), atMs: NOW, optimistic: null, abort, nowMs: NOW }),
    ).toMatchObject({ state: 'idle', pendingDelivery: true, serverOpenTurnToken: 'tt_1' });
  });

  test('a turn on its way to the runtime is pending and keeps its token, so Stop can name it', () => {
    expect(
      projectServerWorking({ turns: [], working: working('working', { pending_delivery: true }), atMs: NOW, optimistic: null, abort: null, nowMs: NOW }),
    ).toMatchObject({ state: 'working', pendingDelivery: true, serverOpenTurnToken: 'tt_1' });
  });

  test('an idle frame inside the grace after acceptance does not cancel the send', () => {
    const receipt = { messageId: 'm1', atMs: NOW - 500, acceptedAtMs: NOW - 400 };
    expect(
      projectServerWorking({ turns: [], working: working('idle'), atMs: NOW, optimistic: receipt, abort: null, nowMs: NOW }).state,
    ).toBe('working');
    // Past the grace, the server's idle is believed: the send ran and ended.
    expect(
      projectServerWorking({ turns: [],
        working: working('idle'),
        atMs: NOW - 400 + SERVER_WORKING_SEND_GRACE_MS + 1,
        optimistic: receipt,
        abort: null,
        nowMs: NOW + SERVER_WORKING_SEND_GRACE_MS,
      }),
    ).toMatchObject({ state: 'idle', source: 'server' });
  });

  test('a stop the server has not reflected yet shows idle; after the grace the server decides', () => {
    const abort = { atMs: NOW - 100, settledAtMs: NOW - 50 };
    expect(
      projectServerWorking({ turns: [], working: working('working'), atMs: NOW, optimistic: null, abort, nowMs: NOW }),
    ).toMatchObject({ state: 'idle', source: 'optimistic' });
    expect(
      projectServerWorking({ turns: [],
        working: working('working'),
        atMs: NOW - 50 + SERVER_WORKING_SEND_GRACE_MS + 1,
        optimistic: null,
        abort,
        nowMs: NOW + SERVER_WORKING_SEND_GRACE_MS,
      }).state,
    ).toBe('working');
  });

  test('a receipt past its cap answers nothing', () => {
    const receipt = { messageId: 'm1', atMs: NOW - 120_000, acceptedAtMs: null };
    expect(
      projectServerWorking({ turns: [], working: working('idle'), atMs: NOW, optimistic: receipt, abort: null, nowMs: NOW }).state,
    ).toBe('idle');
  });
});

describe('serverWorkingExpiryAtMs', () => {
  test('is null with no receipt, and the earliest receipt deadline otherwise', () => {
    expect(serverWorkingExpiryAtMs({ optimistic: null, abort: null })).toBeNull();
    const at = serverWorkingExpiryAtMs({
      optimistic: { messageId: 'm1', atMs: NOW, acceptedAtMs: NOW + 10 },
      abort: null,
    });
    expect(at).toBe(NOW + 10 + SERVER_WORKING_SEND_GRACE_MS);
  });
});

describe('the server verdict has a maximum age', () => {
  // The server re-sends an unchanged turn frame every 20 s. A connected stream
  // that stops sending them must not hold "working" (and the Stop button) forever.
  test('a verdict decides while the server keeps re-sending it, and not past three missed frames', () => {
    expect(SERVER_WORKING_VERDICT_MAX_MS).toBe(60_000);
    expect(serverWorkingVerdictFresh(NOW - 59_999, NOW)).toBe(true);
    expect(serverWorkingVerdictFresh(NOW - 60_000, NOW)).toBe(false);
    expect(serverWorkingVerdictFresh(undefined, NOW)).toBe(false);
  });

  test('the hook re-projects the moment the verdict ages out, with no receipt open', () => {
    expect(serverWorkingExpiryAtMs({ optimistic: null, abort: null, atMs: NOW })).toBe(NOW + SERVER_WORKING_VERDICT_MAX_MS);
    expect(serverWorkingExpiryAtMs({ optimistic: null, abort: null })).toBeNull();
  });
});
