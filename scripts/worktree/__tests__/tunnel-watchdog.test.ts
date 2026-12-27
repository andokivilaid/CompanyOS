import { describe, expect, test } from 'bun:test';
import { TUNNEL_BIRTH_MAX_MS, TUNNEL_FAILURE_GAP_MS, TUNNEL_GRACE_MS, tunnelDeadReason, tunnelInGrace } from '../lib';

const MINTED = 1_000_000;
const old = MINTED + TUNNEL_GRACE_MS; // first instant the watchdog may probe

describe('tunnel watchdog verdict', () => {
  test('a tunnel younger than the grace is never dead, however many probes failed', () => {
    const now = MINTED + TUNNEL_GRACE_MS - 1;
    expect(tunnelInGrace(now, MINTED)).toBe(true);
    expect(tunnelDeadReason({ nowMs: now, mintedAtMs: MINTED, procExited: false, failuresMs: [MINTED + 10, MINTED + 70, MINTED + 130], everAnswered: true })).toBeNull();
  });

  test('one failed probe is not dead', () => {
    expect(tunnelDeadReason({ nowMs: old + 30_000, mintedAtMs: MINTED, procExited: false, failuresMs: [old + 30_000], everAnswered: true })).toBeNull();
  });

  test('two failed probes less than 60 s apart are not dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS - 1];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f, everAnswered: true })).toBeNull();
  });

  test('two failed probes 60 s apart are dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f, everAnswered: true })).toBe('no health');
  });

  test('failures recorded inside the grace do not count toward the two', () => {
    const f = [MINTED + 10_000, old + 1_000];
    expect(tunnelDeadReason({ nowMs: old + 1_000, mintedAtMs: MINTED, procExited: false, failuresMs: f, everAnswered: true })).toBeNull();
  });

  test('a tunnel that never answered is not dead while it is being born: its hostname is still on its way into DNS', () => {
    // The verdict the old rule gave at 244 s, on a day hostnames took 4 min to resolve.
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS, old + 1_000 + 2 * TUNNEL_FAILURE_GAP_MS];
    expect(tunnelDeadReason({ nowMs: f[2], mintedAtMs: MINTED, procExited: false, failuresMs: f, everAnswered: false })).toBeNull();
    const last = MINTED + TUNNEL_BIRTH_MAX_MS - 1;
    expect(tunnelDeadReason({ nowMs: last, mintedAtMs: MINTED, procExited: false, failuresMs: [...f, last], everAnswered: false })).toBeNull();
  });

  test('a tunnel that never answered in the whole birth window is dead', () => {
    const f = [MINTED + TUNNEL_BIRTH_MAX_MS - TUNNEL_FAILURE_GAP_MS, MINTED + TUNNEL_BIRTH_MAX_MS];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f, everAnswered: false })).toBe('no health');
  });

  test('an exited cloudflared is dead also while it is being born', () => {
    expect(tunnelDeadReason({ nowMs: old + 1_000, mintedAtMs: MINTED, procExited: true, failuresMs: [], everAnswered: false })).toBe('cloudflared exited');
  });

  test('an exited cloudflared is dead at any age', () => {
    expect(tunnelDeadReason({ nowMs: MINTED + 5_000, mintedAtMs: MINTED, procExited: true, failuresMs: [], everAnswered: true })).toBe('cloudflared exited');
  });
});
