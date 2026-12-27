/**
 * The URL placeholder of the convex steps `kortix apps launch` prints
 * (Config Volume Plan P6.3). A step pasted with the placeholder unreplaced
 * must not act on it as shell syntax: unquoted, `<convex URL>` is a redirection
 * from a file named `<convex`, and a folder named like the App in the step's
 * folder makes the shell create a file named after the admin key. The slug
 * `convex` is such a folder: the code folder holds `convex/`. The steps:
 * apps-source-launch-steps.test.ts. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { box, flagOff, setUp, tearDown } from './support/apps-source-harness.ts';
import { nextSteps, runSteps } from './support/apps-source-steps.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('kortix apps launch: a convex step pasted with the URL placeholder unreplaced', () => {
  test.each([
    ['live', () => {}, () => join(box.mount, 'Apps', 'convex')],
    ['flag off', flagOff, () => join(box.repo, 'apps', 'convex')],
  ] as const)('%s, convex named like the folder of its own code: it creates no file, and the admin key is in no file name', async (_state, state, code) => {
    state();
    const steps = await nextSteps('convex', 'convex');
    mkdirSync(join(code(), 'convex'), { recursive: true });
    const r = await runSteps(steps, join(code(), 'convex', 'hello.ts'), 'fresh', { slug: 'convex', url: null });
    expect(r.code, r.stderr).toBe(0);
    // The convex CLI gets the placeholder as the URL, and fails there (the stub records it).
    expect(r.calls.at(-1)).toContain('url=<convex URL> key=synthetic-admin-key');
    const names = readdirSync(box.tmp, { recursive: true }).map(String);
    expect(names.filter((name) => name.includes('synthetic-admin-key') || name.includes('ADMIN_KEY') || name.endsWith('<convex'))).toEqual([]);
  });
});
