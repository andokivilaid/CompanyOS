/**
 * Run the next steps `kortix apps launch` prints (apps-source-launch-steps.test.ts,
 * apps-source-launch-quoting.test.ts). The CLI runs as a process against the fake API.
 */
import { expect } from 'bun:test';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { box, CLI_ENTRY, cliEnv, PROJECT, runCli, writeFile } from './apps-source-harness.ts';

export const nextSteps = async (template: string, name?: string) => {
  const r = await runCli(['apps', 'launch', '--template', template, ...(name ? ['--name', name] : []), '--no-deploy', '--json']);
  expect(r.code).toBe(0);
  return (JSON.parse(r.stdout) as { next_steps: string[] }).next_steps;
};

/**
 * The steps as a session runs them, with the user's edit of the code before the
 * last step, which pushes it: in order in one shell that starts in the
 * checkout (`one`), or each step in a new shell that starts in the checkout
 * (`fresh`), as an agent's bash tool runs them. `kortix` is the real CLI
 * against the fake API, but `kortix apps auth-env` prints two synthetic lines
 * (the fake API has no App to sign in to). `npm` and `npx` record the folder
 * they run in and what they get.
 */
export async function runSteps(steps: string[], edit: string, mode: 'one' | 'fresh' = 'one', opts: { slug?: string; url?: string | null } = {}) {
  const { slug = 'backend', url = 'https://backend.example.test' } = opts;
  const bin = join(box.tmp, 'bin');
  const log = join(box.tmp, 'steps.log');
  writeFile(join(bin, 'kortix'), [
    '#!/bin/sh',
    `case "$1 $2" in 'apps auth-env') printf 'KORTIX_ISSUER=https://issuer.example.test\\nKORTIX_AUDIENCE=app-1\\n'; exit 0 ;; esac`,
    `exec '${process.execPath}' '${CLI_ENTRY}' "$@" --project '${PROJECT}'`,
    '',
  ].join('\n'));
  writeFile(join(bin, 'npm'), [
    '#!/bin/sh',
    `echo "npm $* @ $(pwd -P)" >> '${log}'`,
    // The real npm installs in a parent folder's package when this folder has none: here that is a failure.
    `if [ "$1" = init ]; then printf '{}' > package.json; exit 0; fi`,
    `[ -f package.json ] || { echo 'npm i: no package.json here: it would install in a parent folder' >&2; exit 1; }`,
    "printf '{}' > package-lock.json; mkdir -p node_modules/convex",
    '',
  ].join('\n'));
  writeFile(join(bin, 'npx'), [
    '#!/bin/sh',
    `if [ "$2 $3" = 'env set' ]; then value=$(cat); else value=; fi`,
    `echo "npx $* <$value> @ $(pwd -P) url=$CONVEX_SELF_HOSTED_URL key=$CONVEX_SELF_HOSTED_ADMIN_KEY code=$(ls convex 2>/dev/null)" >> '${log}'`,
    '',
  ].join('\n'));
  for (const file of ['kortix', 'npm', 'npx']) chmodSync(join(bin, file), 0o755);
  // Every step but the one in the Apps tab, with the URL the user fills in (`url`; null leaves the placeholder as printed, a step pasted unreplaced).
  const commands = steps.filter((step) => !step.includes('→')).map((step) => (url === null ? step : step.replace(/<[\w-]+ URL>/g, url)));
  const script = [
    ...commands.slice(0, -1),
    'mkdir -p "$EDIT_DIR" && printf \'export {}\' > "$EDIT"',
    commands.at(-1)!,
    'pwd -P',
  ];
  // Each command stops the run at its first failure.
  const guard = (command: string) => [command, 'status=$?; [ "$status" -eq 0 ] || exit "$status"'].join('\n');
  const scripts = mode === 'one' ? [script.map(guard).join('\n')] : script.slice(0, -1).map(guard);
  const results = [];
  for (const text of scripts) {
    const proc = Bun.spawn(['sh', '-c', text], {
      cwd: box.repo,
      env: { ...cliEnv(), PATH: `${bin}:${process.env.PATH}`, [`${slug.toUpperCase().replace(/-/g, '_')}_ADMIN_KEY`]: 'synthetic-admin-key', EDIT: edit, EDIT_DIR: dirname(edit) },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timeout = setTimeout(() => proc.kill(), 20_000);
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timeout));
    results.push({ code, stdout, stderr });
    if (code !== 0) break;
  }
  const last = results.at(-1)!;
  return {
    code: last.code,
    stdout: last.stdout,
    stderr: results.map((r) => r.stderr).join(''),
    calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  };
}
