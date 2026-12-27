import { expect, test } from 'bun:test';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';

const root = resolve(import.meta.dir, '../../../..');
const resultSchema = z.object({
  identities: z.tuple([
    z.object({ snapshotName: z.string(), swapKey: z.string() }),
    z.object({ snapshotName: z.string(), swapKey: z.string() }),
  ]),
  swaps: z.array(z.boolean()), providerCalls: z.number(), connectorDigest: z.string(),
});

test('CLI recipe drift changes project and platform identities and forbids an agent-only swap', async () => {
  const tree = await mkdtemp(join(tmpdir(), 'cli-recipe-'));
  try {
    // Copy inputs, not caches or compiled artifacts. Every observation imports
    // the real identity and swap entry points in a new process from this tree.
    for (const dir of ['apps/api', 'apps/cli', 'apps/kortix-sandbox-agent-server', 'apps/sandbox',
      'packages/shared', 'packages/sdk', 'packages/starter', 'packages/api-contract', 'packages/voice']) {
      await mkdir(resolve(tree, dir, '..'), { recursive: true });
      await cp(join(root, dir), join(tree, dir), {
        recursive: true, filter: (path) => !['node_modules', 'dist', '__tests__'].includes(basename(path))
          && !basename(path).startsWith('.env') && !/\.(test|spec)\.tsx?$/.test(path),
      });
      if (dir !== 'apps/sandbox') await symlink(join(root, dir, 'node_modules'), join(tree, dir, 'node_modules'));
    }
    for (const name of await readdir(join(root, 'packages'))) {
      if (!['shared', 'sdk', 'starter', 'api-contract', 'voice'].includes(name)) {
        await symlink(join(root, 'packages', name), join(tree, 'packages', name));
      }
    }
    await symlink(join(root, 'node_modules'), join(tree, 'node_modules'));
    const fixturePath = 'apps/api/src/snapshots/__tests__/fixtures/cli-build-identity.ts';
    const fixture = join(tree, fixturePath);
    await mkdir(resolve(fixture, '..'), { recursive: true });
    await cp(join(root, fixturePath), fixture);
    const previous = join(tree, 'previous.json');
    const observe = async (withPrevious = false) => {
      const child = Bun.spawn([process.execPath, `--env-file=${join(root, 'apps/api/scripts/test.env')}`, fixture, ...(withPrevious ? [previous] : [])], {
        cwd: tree, env: { PATH: process.env.PATH, KORTIX_DISABLE_SANDBOX_ENV_FILE: '1' }, stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`Identity process exited ${exitCode}: ${stderr}`);
      return resultSchema.parse(JSON.parse(stdout.trim().split('\n').at(-1) ?? ''));
    };
    const before = await observe();
    await writeFile(previous, JSON.stringify(before.identities));
    expect(await observe(true)).toEqual(before);

    const daemonRecipe = join(tree, 'apps/kortix-sandbox-agent-server/scripts/build.sh');
    await writeFile(daemonRecipe, `${await readFile(daemonRecipe, 'utf8')}\n# daemon recipe drift\n`);
    const daemon = await observe(true);
    expect(daemon.identities.map(({ swapKey }) => swapKey)).toEqual(before.identities.map(({ swapKey }) => swapKey));
    expect(daemon.swaps).toEqual([true, true]);
    expect(daemon.providerCalls).toBe(4);
    for (let i = 0; i < 2; i++) expect(daemon.identities[i]?.snapshotName).not.toBe(before.identities[i]?.snapshotName);
    await writeFile(daemonRecipe, await readFile(join(root, 'apps/kortix-sandbox-agent-server/scripts/build.sh')));

    const cliRecipe = join(tree, 'apps/cli/scripts/build.sh');
    const recipe = await readFile(cliRecipe, 'utf8');
    // Same compiler/target/version and source: only the compile flag changes.
    expect(recipe).toContain('--bytecode-depth=0');
    await writeFile(cliRecipe, recipe.replace('--bytecode-depth=0', '--bytecode-depth=1'));
    const cli = await observe(true);
    expect(cli.connectorDigest).toBe(before.connectorDigest);
    for (let i = 0; i < 2; i++) {
      expect(cli.identities[i]?.snapshotName).not.toBe(before.identities[i]?.snapshotName);
      expect(cli.identities[i]?.swapKey).not.toBe(before.identities[i]?.swapKey);
    }
    expect(cli.swaps).toEqual([false, false]);
    expect(cli.providerCalls).toBe(0);
    expect(await observe(true)).toEqual(cli);

    await rm(cliRecipe);
    await expect(observe()).rejects.toThrow(/ENOENT[^\n]*apps\/cli\/scripts\/build\.sh/);
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
}, 30_000);
