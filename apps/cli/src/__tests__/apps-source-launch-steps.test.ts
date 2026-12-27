/**
 * The next steps `kortix apps launch` prints (Config Volume Plan P6.3). With
 * the project folder live, the App's code stays in the project folder, which
 * every session of the workspace mounts and which has a size cap: the steps
 * install and build in the stage folder, a copy outside it. `kortix apps
 * source` and `stage` find kortix.yaml only from the checkout, so a step that
 * works in the stage folder enters it in a subshell. Each step stands alone:
 * it sets what it needs, so an agent's bash tool, which starts a new shell
 * for each call, runs the steps one at a time. The quoting of a path the
 * steps print: apps-source-launch-quoting.test.ts. A placeholder pasted
 * unreplaced: apps-source-launch-paste.test.ts. Where the files go:
 * apps-source-launch.test.ts. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { APP_TEMPLATES } from '@kortix/shared/app-templates';
import { box, drivesCalls, flagOff, setUp, tearDown } from './support/apps-source-harness.ts';
import { nextSteps, runSteps } from './support/apps-source-steps.ts';

beforeEach(setUp);
afterEach(tearDown);

/** The folder each `cd` of the steps enters. */
const entered = (steps: string[]) => steps.flatMap((line) => [...line.matchAll(/\bcd\s+("[^"]*"|[^\s;&|)]+)/g)].map((match) => match[1]!));

describe('kortix apps launch: the next steps it prints (--json next_steps)', () => {
  test.each(Object.keys(APP_TEMPLATES))('live, every template (%s): each step runs from the checkout and enters only the stage folder, in a subshell; no step names the checkout copy, which is older than the project folder', async (name) => {
    const slug = APP_TEMPLATES[name]!.defaultName;
    for (const line of await nextSteps(name)) {
      // `cd` only as the first command of a subshell, into the stage folder this step asked for.
      for (const match of line.matchAll(/(^|.)\bcd\s+("[^"]*"|\S+)/g)) {
        expect(match[1], line).toBe('(');
        expect(match[2], line).toBe('"$BUILD"');
      }
      if (line.includes('$BUILD')) expect(line.indexOf(`BUILD="$(kortix apps stage ${slug})" && `), line).toBeGreaterThanOrEqual(0);
      if (line.includes('$BUILD')) expect(line.indexOf(`BUILD="$(kortix apps stage ${slug})"`), line).toBeLessThan(line.indexOf('"$BUILD"'));
      // No kortix call in the stage folder: it holds no kortix.yaml.
      for (const subshell of line.matchAll(/\(cd [^)]*\)/g)) expect(subshell[0], line).not.toContain('kortix ');
      expect(line).not.toMatch(new RegExp(`(^|[\\s'"])apps/${slug}\\b`));
    }
  });

  test('flag off, convex: the steps install in apps/backend of the checkout, each in a subshell, and create package.json first', async () => {
    flagOff();
    const steps = await nextSteps('convex');
    expect(new Set(entered(steps))).toEqual(new Set(['apps/backend']));
    expect(steps[0]).toStartWith('mkdir -p apps/backend && (cd apps/backend && { [ -f package.json ] || npm init -y >/dev/null; } && npm i convex@');
    expect(drivesCalls()).toHaveLength(0);
  });

  test.each([['live', () => {}], ['flag off', flagOff]])('%s, convex: every step that runs the convex CLI sets the App URL and the admin key itself, with the same quoted URL placeholder, say where the URL comes from, and no step exports them', async (_state, state) => {
    state();
    const steps = await nextSteps('convex');
    const cli = steps.filter((step) => step.includes('npx '));
    expect(cli).toHaveLength(2);
    for (const step of cli) {
      // Single-quoted: `<` and `>` of a placeholder pasted unreplaced would be redirections.
      expect(step).toContain(`CONVEX_SELF_HOSTED_URL='<backend URL>' CONVEX_SELF_HOSTED_ADMIN_KEY="$BACKEND_ADMIN_KEY" npx `);
      // The step says where the URL comes from.
      expect(step).toContain('kortix apps show backend --json, field .app.url');
      expect(step).not.toContain('export ');
    }
    expect(steps.filter((step) => step.includes('export '))).toEqual([]);
  });
});

describe('kortix apps launch: the next steps, run', () => {
  const live = {
    state: () => {},
    /** npm and the convex CLI run in the stage folder. */
    build: () => join(box.home, '.cache', 'kortix', 'build', 'backend'),
    /** The code stays in the project folder, with its package files and nothing that npm made. */
    code: () => join(box.mount, 'Apps', 'backend'),
    codeHolds: ['convex', 'dashboard', 'package-lock.json', 'package.json'],
  };
  const off = {
    state: flagOff,
    build: () => join(box.repo, 'apps', 'backend'),
    code: () => join(box.repo, 'apps', 'backend'),
    codeHolds: ['convex', 'dashboard', 'node_modules', 'package-lock.json', 'package.json'],
  };

  test.each([
    ['live', 'one', live],
    ['live', 'fresh', live],
    ['flag off', 'one', off],
    ['flag off', 'fresh', off],
  ] as const)('%s, convex, %s shell: npm and the convex CLI run in the build folder after package.json is made, package.json lands with the code, and the last step pushes the edit made after the install', async (_state, mode, row) => {
    row.state();
    const steps = await nextSteps('convex');
    const convex = steps[0]!.match(/npm i (convex@[\d.]+)/)![1]!;
    const r = await runSteps(steps, join(row.code(), 'convex', 'hello.ts'), mode);
    expect(r.code, r.stderr).toBe(0);
    // The shell ends in the checkout.
    if (mode === 'one') expect(r.stdout.trim()).toBe(box.repo);
    const env = 'url=https://backend.example.test key=synthetic-admin-key';
    expect(r.calls).toEqual([
      `npm init -y @ ${row.build()}`,
      `npm i ${convex} @ ${row.build()}`,
      `npx convex env set KORTIX_ISSUER <https://issuer.example.test> @ ${row.build()} ${env} code=`,
      `npx convex env set KORTIX_AUDIENCE <app-1> @ ${row.build()} ${env} code=`,
      `npx ${convex} deploy <> @ ${row.build()} ${env} code=hello.ts`,
    ]);
    expect(readdirSync(row.code()).sort()).toEqual(row.codeHolds);
    expect(existsSync(join(row.build(), 'node_modules', 'convex'))).toBe(true);
  });
});

