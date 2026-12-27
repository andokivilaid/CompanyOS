import { describe, expect, test } from 'bun:test';

import { startSession } from './session-actions.ts';

/** A client that records the create body. */
function recorder() {
  const bodies: unknown[] = [];
  const client = {
    projects: {
      createSession: async (_projectId: string, body: unknown) => {
        bodies.push(body);
        return { session_id: 'ses_1' };
      },
    },
  } as unknown as Parameters<typeof startSession>[0];
  return { client, bodies };
}

describe('startSession: what the draft picked rides on the create', () => {
  test('a model (its two ids only) and an effort go with the first prompt as pending_prompt, the agent as agent_name', async () => {
    const { client, bodies } = recorder();
    const model = { providerID: 'kortix', modelID: 'deepseek-v4' };
    const picked = { ...model, provider: 'Kortix' };
    expect(await startSession(client, 'p1', ' hi ', { agent: 'mykortix', model: picked, variant: 'high' })).toBe('ses_1');
    expect(bodies).toEqual([
      { pending_prompt: { text: 'hi', agent: 'mykortix', model, variant: 'high' }, agent_name: 'mykortix' },
    ]);
  });

  test('only an agent: initial_prompt and agent_name, as before', async () => {
    const { client, bodies } = recorder();
    await startSession(client, 'p1', 'hi', { agent: 'engineering' });
    expect(bodies).toEqual([{ initial_prompt: 'hi', agent_name: 'engineering' }]);
  });

  test('nothing picked: the workspace defaults', async () => {
    const { client, bodies } = recorder();
    await startSession(client, 'p1', 'hi');
    expect(bodies).toEqual([{ initial_prompt: 'hi' }]);
  });

  test('a file from this computer: the first prompt carries its file part and name', async () => {
    const { client, bodies } = recorder();
    const file = { type: 'file' as const, attachment_id: 'att_1', filename: 'shot.png', mime: 'image/png' };
    await startSession(client, 'p1', '/Users/ada/shot.png what is this?', {}, [file]);
    expect(bodies).toEqual([
      {
        pending_prompt: {
          text: '/Users/ada/shot.png what is this?',
          agent: null,
          model: null,
          variant: null,
          attachment_names: ['shot.png'],
          parts: [{ type: 'text', text: '/Users/ada/shot.png what is this?' }, file],
        },
      },
    ]);
  });
});
