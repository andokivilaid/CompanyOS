import { expect, mock, test } from 'bun:test';
import type { SandboxTurnIdentity } from '../../projects/session-turn-ledger';

const accepted: Array<Partial<SandboxTurnIdentity> | null | undefined> = [];
const realLifecycle = await import('../../projects/sandbox-turn-lifecycle');
mock.module('../../projects/sandbox-turn-lifecycle', () => ({
  ...realLifecycle,
  beginSandboxTurn: async () => 'granted',
  acceptSandboxTurn: async (_target: unknown, _token: string, identity?: Partial<SandboxTurnIdentity> | null) => {
    accepted.push(identity ? { ...identity } : identity);
    return true;
  },
  abandonSandboxTurn: async () => undefined,
}));
const { createTurnLifecycle } = await import('./turn-start');

test('acceptance persists the runtime-assigned message identity learned after delivery began', async () => {
  const identity: SandboxTurnIdentity = { runtimeSessionId: 'root', messageId: null };
  const turn = createTurnLifecycle('box', identity);
  await turn.begin();
  identity.messageId = 'runtime-message';
  await turn.accept();
  expect(accepted).toEqual([{ runtimeSessionId: 'root', messageId: 'runtime-message' }]);
});
