import { describe, expect, mock, test } from 'bun:test';
// A LISTEN that fails must end the client it created. postgres.js keeps a
// LISTEN client reconnecting on its own after a failed first connect and holds
// the first connection it gets; one abandoned client per retry took every slot
// of dev's session pooler (2026-12-07).
process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';

let failOnChannel = 3;
const clients: Array<{ listened: string[]; ended: number }> = [];
mock.module('postgres', () => ({
  default: () => {
    const client = { listened: [] as string[], ended: 0 };
    clients.push(client);
    return {
      listen: async (channel: string) => {
        if (client.listened.length + 1 === failOnChannel) {
          throw new Error('(EMAXCONNSESSION) max clients reached in session mode');
        }
        client.listened.push(channel);
      },
      notify: async () => {},
      end: async () => {
        client.ended += 1;
      },
    };
  },
}));
const broadcast = await import('./pg-broadcast');

describe('startConfigBaseMoveBroadcast', () => {
  test('a LISTEN that fails partway ends its client and reports no subscription', async () => {
    expect(await broadcast.startConfigBaseMoveBroadcast()).toBe(false);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.listened).toHaveLength(2);
    expect(clients[0]!.ended).toBe(1);
    await broadcast.stopConfigBaseMoveBroadcast();
  });

  test('a LISTEN that fails on the first channel ends its client too', async () => {
    failOnChannel = 1;
    expect(await broadcast.startConfigBaseMoveBroadcast()).toBe(false);
    expect(clients.at(-1)!.ended).toBe(1);
    await broadcast.stopConfigBaseMoveBroadcast();
  });

  test('a subscription that succeeds keeps its client until stop', async () => {
    failOnChannel = 0;
    expect(await broadcast.startConfigBaseMoveBroadcast()).toBe(true);
    const client = clients.at(-1)!;
    expect(client.ended).toBe(0);
    await broadcast.stopConfigBaseMoveBroadcast();
    expect(client.ended).toBe(1);
  });
});
