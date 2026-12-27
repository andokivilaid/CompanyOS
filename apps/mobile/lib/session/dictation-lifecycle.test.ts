import { expect, test } from 'bun:test';
import { dictationReleased, registerDictation, releaseDictation } from './dictation-lifecycle';

test('sign-out waits for a delayed recorder stop before scoped cleanup can run', async () => {
  const files: string[] = ['other-user'];
  let finish: (() => void) | undefined;
  const unregister = registerDictation('exiting-user', async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    files.push('exiting-user');
  });
  let cleaned = false;
  const releasing = releaseDictation('exiting-user').then(() => {
    files.splice(files.indexOf('exiting-user'), 1);
    cleaned = true;
  });
  expect(dictationReleased('exiting-user')).toBe(true);
  expect(cleaned).toBe(false);
  finish?.();
  await releasing;
  expect(files).toEqual(['other-user']);
  unregister();
});
