import { describe, expect, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

import { agentConfigSaveOptions } from '../../internal/hooks/projects/use-agent-config';
import { agentSavesDone } from './use-delete-agent';

/** A save the test ends by hand, in the queue every agent save of the project uses. */
function pendingSave(client: QueryClient, projectId: string) {
  let end = (_failed?: boolean) => {};
  const done = client
    .getMutationCache()
    .build(client, {
      ...agentConfigSaveOptions(projectId),
      mutationFn: () => new Promise<void>((resolve, reject) => (end = (failed) => (failed ? reject(new Error('refused')) : resolve()))),
    })
    .execute(undefined)
    .catch(() => {});
  return { done, end: (failed?: boolean) => end(failed) };
}
const settled = async (promise: Promise<void>) => {
  let is = false;
  void promise.then(() => (is = true));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return is;
};

describe('agentSavesDone', () => {
  test('waits for the save that is out: a save landing after the delete would write the agent back', async () => {
    const client = new QueryClient();
    const save = pendingSave(client, 'p1');
    const ready = agentSavesDone(client, 'p1');
    expect(await settled(ready)).toBe(false);
    save.end();
    await ready;
    client.clear();
  });

  test('a refused save does not hold the delete back', async () => {
    const client = new QueryClient();
    const save = pendingSave(client, 'p1');
    const ready = agentSavesDone(client, 'p1');
    await settled(ready);
    save.end(true);
    await ready;
    client.clear();
  });

  test('with no save out, or one in another workspace, it is ready at once', async () => {
    const client = new QueryClient();
    const other = pendingSave(client, 'p2');
    expect(await settled(agentSavesDone(client, 'p1'))).toBe(true);
    other.end();
    await other.done;
    client.clear();
  });
});
