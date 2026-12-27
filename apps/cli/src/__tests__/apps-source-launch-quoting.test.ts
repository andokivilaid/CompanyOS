/**
 * A path the next steps `kortix apps launch` prints is shell-quoted, so a
 * folder name with shell syntax cannot run when a person pastes the steps
 * (Config Volume Plan P6.3). The steps themselves: apps-source-launch-steps.test.ts.
 * The CLI runs as a process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { box, cliEnv, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';
import { runSteps } from './support/apps-source-steps.ts';

beforeEach(setUp);
afterEach(tearDown);

/**
 * The first name holds a single quote, which the quoting must escape. The second
 * holds none: its only unsafe characters are a space, `$`, parentheses and a
 * backtick, so a safe set that admits them prints the path as it is.
 */
const NAMES = ["my $HOME 'app' `touch pwned` $(touch pwned)", 'plain `touch pwned` $(touch pwned) dir'];

describe.each(NAMES)('kortix apps launch: a folder named %s in the steps', (NAME) => {
  /** The name as one single-quoted shell word. */
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const folder = () => join(box.mount, NAME);
  const link = (slug: string) => {
    mkdirSync(folder(), { recursive: true });
    symlinkSync(join('..', NAME), join(box.mount, 'Apps', slug));
  };
  const launch = async (template: string, slug: string) => {
    const r = await runCli(['apps', 'launch', '--template', template, '--name', slug, '--no-deploy', '--json']);
    expect(r.code, r.stderr).toBe(0);
    return (JSON.parse(r.stdout) as { next_steps: string[] }).next_steps;
  };
  const pwned = () => [box.repo, box.tmp, box.home, box.mount, folder()].filter((dir) => existsSync(join(dir, 'pwned')));

  test('watcher: the first step names the folder exactly, quoted: run in a shell it runs the file in that folder, and nothing else is made', async () => {
    link('pricewatch');
    const [edit] = await launch('watcher', 'pricewatch');
    expect(edit).toStartWith(`${quote(join(folder(), 'watch.js'))}   #`);
    // The file prints the name it was run by.
    const marker = join(box.tmp, 'marker');
    writeFile(join(folder(), 'watch.js'), `#!/bin/sh\nprintf '%s' "$0" > '${marker}'\n`);
    chmodSync(join(folder(), 'watch.js'), 0o755);
    const proc = Bun.spawn(['sh', '-c', edit!], { cwd: box.repo, env: cliEnv(), stdout: 'pipe', stderr: 'pipe' });
    expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
    expect(readFileSync(marker, 'utf8')).toBe(join(folder(), 'watch.js'));
    expect(pwned()).toEqual([]);
  });

  test('live, convex: each comment that names the folder quotes it, and the steps run with it make nothing outside the stage folder and the folder itself', async () => {
    link('backend');
    const steps = await launch('convex', 'backend');
    expect(steps[0]).toContain(`package.json goes back to ${quote(folder())};`);
    expect(steps[0]).toContain(`the App's code: ${quote(join(folder(), 'convex'))}`);
    expect(steps.find((step) => step.includes('after each edit in'))).toContain(`after each edit in ${quote(folder())}:`);
    for (const mode of ['one', 'fresh'] as const) {
      const r = await runSteps(steps, join(folder(), 'convex', 'hello.ts'), mode);
      expect(r.code, r.stderr).toBe(0);
    }
    expect(readdirSync(folder()).sort()).toEqual(['convex', 'dashboard', 'package-lock.json', 'package.json']);
    expect(readdirSync(join(box.mount, 'Apps')).sort()).toEqual(['backend']);
    expect(pwned()).toEqual([]);
  });
});

describe('kortix apps launch: a folder name with a control character', () => {
  test('a folder whose name holds a newline is refused before launch writes anything: the steps never print it', async () => {
    mkdirSync(join(box.mount, 'bad\nname'));
    symlinkSync(join('..', 'bad\nname'), join(box.mount, 'Apps', 'pricewatch'));
    const before = readFileSync(join(box.repo, 'kortix.yaml'), 'utf8');
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('control character');
    expect(readdirSync(join(box.mount, 'bad\nname'))).toEqual([]);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(before);
  });
});
