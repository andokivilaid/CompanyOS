/**
 * An App's `path` in kortix.yaml that holds a control character is refused
 * (CWE-150), with the project folder live and off: no App folder needs one,
 * and `$(kortix apps source <slug>)` gets the real path or nothing. Other
 * values that reach the terminal: apps-source-escapes.test.ts. The CLI runs
 * as a process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, box, expectPlain, flagOff, runCli, setUp, tearDown } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

/** kortix.yaml with the App `evil` at `path`, a YAML double-quoted scalar (`\x1b` is ESC). */
function manifestWithPath(path: string) {
  writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  evil:', `    path: "${path}"`, '    type: static', ''].join('\n'));
}

const PATHS = [
  ['an OSC 52 clipboard write', 'apps/evil\\x1b]52;c;aGk=\\x07'],
  ['a C1 CSI that clears the screen', 'apps/evil\\u009b2J'],
] as const;

describe('an App path in kortix.yaml that holds a control character', () => {
  test.each(PATHS)('kortix apps source refuses %s with the project folder live and off, and prints none of it', async (_, path) => {
    manifestWithPath(path);
    for (const state of [() => {}, flagOff]) {
      state();
      const r = await runCli(['apps', 'source', 'evil']);
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('control character');
      expectPlain(r);
    }
  });

  test.each([
    ['a mapping', '{ dir: "apps/evil\\u009b2J", note: "\\u202eexe.txt" }'],
    ['a list', '["apps/evil\\u009b2J", "\\u202e"]'],
  ])('a path that is %s, not a string, is refused in source, stage and deploy, with the project folder live and off, and the refusal prints none of its characters', async (_, yaml) => {
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  evil:', `    path: ${yaml}`, '    type: static', ''].join('\n'));
    for (const state of [() => {}, flagOff]) {
      state();
      for (const args of [['apps', 'source', 'evil'], ['apps', 'stage', 'evil'], ['apps', 'deploy', '--manifest-app', 'evil', '--no-wait']]) {
        const r = await runCli(args);
        expect(r.code, args.join(' ')).not.toBe(0);
        expect(r.stdout, args.join(' ')).toBe('');
        expect(r.stderr, args.join(' ')).toContain('The App path in kortix.yaml must be a string path.');
        expectPlain(r);
      }
    }
    expect(existsSync(join(box.home, '.cache'))).toBe(false);
    expect(api.uploaded).toBeNull();
  });

  test('kortix apps stage and kortix apps deploy refuse it before they copy or upload anything', async () => {
    manifestWithPath(PATHS[0][1]);
    const stage = await runCli(['apps', 'stage', 'evil']);
    expect(stage.code).not.toBe(0);
    expect(stage.stdout).toBe('');
    expectPlain(stage);
    expect(existsSync(join(box.home, '.cache'))).toBe(false);
    const deploy = await runCli(['apps', 'deploy', '--manifest-app', 'evil', '--no-wait']);
    expect(deploy.code).not.toBe(0);
    expect(deploy.stderr).toContain('control character');
    expectPlain(deploy);
    expect(api.uploaded).toBeNull();
  });
});
