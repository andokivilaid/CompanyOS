import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import * as realSandboxReaper from '../../projects/sandbox-reaper';

const cfg: { PLATINUM_WEBHOOK_SECRET?: string } = {};
let stoppedCalls: string[] = [];
let stoppedOptions: Array<Record<string, unknown> | undefined> = [];
let removedCalls: string[] = [];
let dedupSeen: Set<string> = new Set();

mock.module('../../config', () => ({ config: cfg }));
mock.module('../../billing/services/webhook-concurrency', () => ({
  recordWebhookEvent: async (id: string) => {
    if (dedupSeen.has(id)) return false;
    dedupSeen.add(id);
    return true;
  },
}));
// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub that
// lists exports by hand deletes every export it omits — the failure surfaces in
// whatever unrelated file imports the missing name next, attributed to no test.
mock.module('../../projects/sandbox-reaper', () => ({
  ...realSandboxReaper,
  reconcileSandboxStoppedByExternalId: async (
    externalId: string,
    _now?: Date,
    options?: Record<string, unknown>,
  ) => {
    stoppedCalls.push(externalId);
    stoppedOptions.push(options);
    return true;
  },
  reconcileSandboxRemovedByExternalId: async (externalId: string) => {
    removedCalls.push(externalId);
    return true;
  },
}));

const { classifyLifecycle, verifyHmacSha256, handlePlatinumWebhook } = await import(
  './sandbox-webhooks'
);

beforeEach(() => {
  cfg.PLATINUM_WEBHOOK_SECRET = undefined;
  stoppedCalls = [];
  stoppedOptions = [];
  removedCalls = [];
  dedupSeen = new Set();
});

describe('classifyLifecycle', () => {
  test('terminal states → stopped', () => {
    for (const s of ['stopped', 'stopping', 'archived', 'archiving']) {
      expect(classifyLifecycle(s, 'sandbox.state.updated')).toBe('stopped');
    }
  });
  test('destroyed/deleted/lost or delete event → removed', () => {
    expect(classifyLifecycle('deleted', 'x')).toBe('removed');
    expect(classifyLifecycle('lost', 'x')).toBe('removed');
    expect(classifyLifecycle(undefined, 'sandbox.deleted')).toBe('removed');
  });
  test('started/running/creating → noop', () => {
    for (const s of ['started', 'running', 'creating', 'resuming']) {
      expect(classifyLifecycle(s, 'sandbox.state.updated')).toBe('noop');
    }
  });
});

describe('verifyHmacSha256 (Platinum)', () => {
  const secret = 'whsec_platinum_test';
  const body = '{"id":"sb1","state":"stopped"}';
  const sig = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  test('accepts a correct hex signature', () => {
    expect(verifyHmacSha256(body, secret, sig)).toBe(true);
  });
  test('accepts sha256= / v1= prefixed', () => {
    expect(verifyHmacSha256(body, secret, `sha256=${sig}`)).toBe(true);
    expect(verifyHmacSha256(body, secret, `v1=${sig}`)).toBe(true);
  });
  test('rejects a wrong signature / missing header', () => {
    expect(verifyHmacSha256(body, secret, 'deadbeef')).toBe(false);
    expect(verifyHmacSha256(body, secret, undefined)).toBe(false);
    expect(verifyHmacSha256(body + 'x', secret, sig)).toBe(false);
  });
});

describe('handlePlatinumWebhook', () => {
  const secret = 'whsec_plat';
  function hmacHeader(body: string, deliveryId?: string): (h: string) => string | undefined {
    const sig = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
    return (h: string) => {
      const name = h.toLowerCase();
      if (name === 'x-platinum-signature') return sig;
      return name === 'webhook-id' ? deliveryId : undefined;
    };
  }
  test('503 when not configured', async () => {
    const r = await handlePlatinumWebhook('{}', () => undefined);
    expect(r.status).toBe(503);
  });
  test('removes on a delete event', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.deleted', id: 'pX', state: 'deleted' });
    const r = await handlePlatinumWebhook(body, hmacHeader(body));
    expect(r.status).toBe(200);
    expect(removedCalls).toEqual(['pX']);
  });
  test('closes billing on a stopped state', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.state_updated', id: 'pA', state: 'stopped' });
    const r = await handlePlatinumWebhook(body, hmacHeader(body));
    expect(r.status).toBe(200);
    expect(stoppedCalls).toEqual(['pA']);
  });
  // `classifyLifecycle` folds `stopping` and `archiving` — both TRANSITIONAL —
  // into `stopped`. A delivery is an unsolicited observation, so mid-turn it
  // must be confirmed by a second one before the box is durably parked
  // (incident 2026-08-17T20:40:03Z, a prod session: one such observation
  // parked a running turn with `stopReason: provider_reconcile`).
  test('a stopped delivery is an OBSERVATION, and says so', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.state_updated', id: 'pC', state: 'stopping' });
    await handlePlatinumWebhook(body, hmacHeader(body));

    expect(stoppedCalls).toEqual(['pC']);
    expect(stoppedOptions).toEqual([{ confirmMidTurnStop: true }]);
  });
  test('401 on bad signature', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const r = await handlePlatinumWebhook('{"id":"pB"}', () => 'bad');
    expect(r.status).toBe(401);
    expect(stoppedCalls).toEqual([]);
  });
  test('noop on started', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.state_updated', id: 'pY', state: 'running' });
    const r = await handlePlatinumWebhook(body, hmacHeader(body));
    expect(r.status).toBe(200);
    expect(stoppedCalls).toEqual([]);
    expect(removedCalls).toEqual([]);
  });

  // The replay guard must never fold two DIFFERENT deliveries into one key. A
  // sandbox fires `stopped` and later `removed` with different bodies: an
  // inventing fallback keyed on `externalId:eventType:` dropped the second and
  // the box kept its earlier terminal outcome (CWE-345, KRTX-4502).
  test('applies a stopped then a removed delivery for the same sandbox', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const stopped = JSON.stringify({ event: 'sandbox.state.updated', sandbox_id: 'sbx_synthetic_2', state: 'stopped' });
    const removed = JSON.stringify({ event: 'sandbox.state.updated', sandbox_id: 'sbx_synthetic_2', state: 'deleted' });
    // No payload `id` and no delivery header: exactly what the finding measured.
    const first = await handlePlatinumWebhook(stopped, hmacHeader(stopped));
    const second = await handlePlatinumWebhook(removed, hmacHeader(removed));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, action: 'removed' });
    expect(stoppedCalls).toEqual(['sbx_synthetic_2']);
    expect(removedCalls).toEqual(['sbx_synthetic_2']);
  });

  // Never DROP a delivery: a body whose sandbox field this handler does not
  // read (one new provider field away, like `sandboxId` was) is still a
  // distinct, signed event. "Not understood" may mean "acknowledged", never
  // "already ran". Only a byte-identical body is a replay.
  test('acknowledges a delivery it cannot classify instead of declaring it a replay', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.state_updated', box: 'sbx_unread', ts: 7 });
    const first = await handlePlatinumWebhook(body, hmacHeader(body));
    const second = await handlePlatinumWebhook(body, hmacHeader(body));
    expect(first.body).toMatchObject({ ok: true });
    expect(second.body).toEqual({ ok: true, deduped: true });
  });

  // A payload that names its sandbox in `id` (`externalId` reads it as the sandbox
  // id) still gets distinct dedup keys per event: the bodies differ, so their
  // hashes differ. Keying on the payload `id` folds every event of that box
  // into one key — the drop again.
  test('applies a stopped then a removed delivery whose payload id is the sandbox', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const stopped = JSON.stringify({ event: 'sandbox.state_updated', id: 'sbx_synthetic_3', state: 'stopped' });
    const removed = JSON.stringify({ event: 'sandbox.state_updated', id: 'sbx_synthetic_3', state: 'deleted' });
    const first = await handlePlatinumWebhook(stopped, hmacHeader(stopped, 'dlv_4'));
    const second = await handlePlatinumWebhook(removed, hmacHeader(removed, 'dlv_5'));
    expect(first.body).toMatchObject({ ok: true, externalId: 'sbx_synthetic_3' });
    expect(second.body).toMatchObject({ ok: true, action: 'removed' });
    expect(stoppedCalls).toEqual(['sbx_synthetic_3']);
    expect(removedCalls).toEqual(['sbx_synthetic_3']);
  });

  // The guard still has to stop a real replay: the SAME delivery, byte for
  // byte, is applied once.
  test('dedupes the same delivery replayed', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.deleted', id: 'pReplay', state: 'deleted' });
    const hdr = hmacHeader(body, 'dlv_3');
    await handlePlatinumWebhook(body, hdr);
    const again = await handlePlatinumWebhook(body, hdr);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, deduped: true });
    expect(removedCalls).toEqual(['pReplay']);
  });

  // Platinum stamps EVERY delivery with a sent-at `ts` in the signed body. Two
  // distinct transitions of one sandbox therefore differ at least in `ts`, so
  // they are distinct deliveries even when nothing else differs: keying on the
  // body's content instead of the delivery's identity folds them into one key
  // and drops the second (CWE-345, KRTX-4502).
  test('applies two distinct deliveries of one sandbox that differ only in the delivery ts', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    // The only field that differs is the delivery `ts`: same sandbox, same
    // event, same state. The deleted init-time fallback
    // `platinum:${externalId}:${eventType}:` (it read `event.timestamp`, which no
    // Platinum delivery carries) saw the same key twice and dropped the second.
    const body = (ts: number) => JSON.stringify({ event: 'sandbox.state_updated', sandbox_id: 'sbx_ts', ts, state: 'stopped' });
    await handlePlatinumWebhook(body(100), hmacHeader(body(100)));
    const second = await handlePlatinumWebhook(body(200), hmacHeader(body(200)));
    expect(second.body).not.toMatchObject({ deduped: true });
    expect(stoppedCalls).toEqual(['sbx_ts', 'sbx_ts']);
  });

  // Every key derives from the signed body, so the unsigned `webhook-id`
  // header cannot mint a fresh key for a captured delivery: rotating it on a
  // byte-identical resend still collides and is deduped (CWE-294).
  test('a captured delivery does not re-apply with a rotated webhook-id', async () => {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ event: 'sandbox.state_updated', sandbox_id: 'sbx_cap', state: 'stopped' });
    await handlePlatinumWebhook(body, hmacHeader(body, 'dlv_cap_1'));
    await handlePlatinumWebhook(body, hmacHeader(body, 'ATTACKER-ROTATED'));
    expect(stoppedCalls).toEqual(['sbx_cap']);
  });
});

describe('a sandbox provider delivery names the provider in the request audit', () => {
  // Provider webhooks are signed, public routes: no auth middleware names the
  // caller. Only a delivery whose signature verified may be attributed to the
  // provider; a forged one stays anonymous and is recorded as denied.
  const { runWithContext } = require('../../lib/request-context');
  const { attachInboundAuditScope } = require('../../shared/audit-scope');
  const secret = 'whsec_plat';

  async function principalAfter(sig: string) {
    cfg.PLATINUM_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ type: 'sandbox.deleted', data: { id: 'sbA' } });
    return runWithContext('POST', '/v1/webhooks/sandbox/platinum', async () => {
      const scope = attachInboundAuditScope({ owner: 'edge', method: 'POST' });
      const header = sig === 'valid' ? createHmac('sha256', secret).update(body, 'utf8').digest('hex') : sig;
      const result = await handlePlatinumWebhook(body, (h: string) => {
        const name = h.toLowerCase();
        if (name === 'x-platinum-signature') return header;
        return name === 'webhook-id' ? 'dlv_audit' : undefined;
      });
      return { status: result.status, principal: scope.principal };
    });
  }

  test('a verified delivery is the provider acting', async () => {
    const { status, principal } = await principalAfter('valid');
    expect(status).toBe(200);
    expect(principal).toMatchObject({
      actorType: 'system',
      authoritativeSource: 'integration',
      authMethod: { kind: 'webhook_signature', provider: 'platinum' },
    });
  });

  test('a forged delivery is refused and names nobody', async () => {
    const { status, principal } = await principalAfter('0'.repeat(64));
    expect(status).toBe(401);
    expect(principal).toEqual({});
  });
});
