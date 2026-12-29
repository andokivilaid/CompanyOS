import { signMessage } from '../shared/crypto';

const SIGNING_KEY = 'test-signing-key';

/** A relay that authenticates, then lets the test push signed messages. */
export class FakeRelay extends EventTarget {
  static OPEN = 1;
  static sockets: FakeRelay[] = [];
  readyState = 1;
  sent: any[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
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
  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
  deliverRaw(msg: unknown) {
    setTimeout(() => this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(msg) })), 1);
  }
  deliverSigned(msg: Record<string, unknown>) {
    const nonce = ++this.nonce;
    this.deliverRaw({ ...msg, _sig: signMessage(SIGNING_KEY, JSON.stringify(msg), nonce), _nonce: nonce });
  }
  serverClose(code: number, reason = '') {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
  }
  responses(id: string) {
    return this.sent.filter((m) => m.id === id);
  }
  notifications(method: string) {
    return this.sent.filter((m) => m.method === method);
  }
}

export const TEST_CONFIG = {
  apiUrl: 'http://127.0.0.1:9/v1/tunnel',
  token: 'kortix_tnl_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
  tunnelId: '00000000-0000-4000-8000-000000000001',
};

export function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const originalWrite = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  return fn().finally(() => {
    process.stdout.write = originalWrite;
  });
}

export async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(5);
  }
}
