import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The checkout's workspace link: the `[kortix]` keys of its git config. */
function gitLink(dir: string): Record<string, string> {
  const out = Bun.spawnSync(['git', '-C', dir, 'config', '--local', '--get-regexp', '^kortix\\.'], { stdout: 'pipe' }).stdout.toString();
  return Object.fromEntries(
    out.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]),
  );
}

let cwd: string;
let server: ReturnType<typeof Bun.serve>;
let hits: Array<{ path: string; auth: string | null }>;
let configFile: string;
let bareRepo: string;
let provisionBodies: unknown[];
let refuseCreation: boolean;
let useLocalRepo: boolean;
let managedRepo: boolean;
let onboardingBodies: unknown[];
let refuseOnboarding: boolean;
let refuseCredential: boolean;
/** The reconcile route's answer; null answers 404 (an API older than the route). */
let reconcileResponse: { status: number; body: unknown } | null;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'kortix-ship-host-'));
  mkdirSync(join(cwd, '.kortix'));
  writeFileSync(join(cwd, 'kortix.yaml'), 'name: synthetic-workspace\n');
  Bun.spawnSync(['git', 'init', '-b', 'main'], { cwd });
  hits = [];
  provisionBodies = [];
  refuseCreation = false;
  useLocalRepo = false;
  managedRepo = false;
  onboardingBodies = [];
  refuseOnboarding = false;
  refuseCredential = false;
  reconcileResponse = null;
  bareRepo = join(cwd, 'remote.git');
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push({ path, auth: req.headers.get('authorization') });
      if (path === '/v1/me') return Response.json({ accounts: [] });
      if (path === '/v1/projects/provision') {
        provisionBodies.push(await req.json());
        if (refuseCreation) return Response.json({ error: 'Free accounts are limited to 1 project.' }, { status: 403 });
        return Response.json({
          project_id: 'created_workspace',
          account_id: 'account_workspace',
          name: 'Workspace',
          repo_url: bareRepo,
          push_token: refuseCredential ? undefined : 'synthetic_push_token',
          metadata: { git: { managed: true } },
        });
      }
      if (path.endsWith('/onboarding')) {
        expect(req.method).toBe('PATCH');
        onboardingBodies.push(await req.json());
        return Response.json({}, { status: refuseOnboarding ? 403 : 200 });
      }
      if (path.endsWith('/git-token')) return refuseCredential
        ? Response.json({ error: 'credential refused' }, { status: 403 })
        : Response.json({ push_token: 'synthetic', repo_url: bareRepo });
      if (path.endsWith('/connectors/sync')) return Response.json({ ok: true });
      if (path.endsWith('/sandbox-templates/reconcile')) {
        expect(req.method).toBe('POST');
        return reconcileResponse
          ? Response.json(reconcileResponse.body, { status: reconcileResponse.status })
          : Response.json({ error: 'Not found' }, { status: 404 });
      }
      if (path.startsWith('/v1/workspaces/'))
        return Response.json({
          project_id: path.split('/').at(-1),
          account_id: 'account_workspace',
          name: 'Workspace',
          repo_url: useLocalRepo ? bareRepo : 'https://git.example.test/workspace.git',
          default_branch: 'main',
          metadata: managedRepo ? { git: { managed: true } } : {},
        });
      return Response.json({ error: 'unexpected request' }, { status: 500 });
    },
  });
  const host = {
    url: `http://127.0.0.1:${server.port}`,
    token: 'tok_workspace',
    user_id: 'user_synthetic',
    user_email: 'agent@example.test',
    account_id: 'account_workspace',
    logged_in_at: '2026-01-01T00:00:00Z',
    default_project: {
      project_id: 'global_default',
      account_id: 'account_workspace',
      name: 'Default',
    },
  };
  configFile = join(cwd, 'config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      active: 'workspace',
      hosts: { workspace: host, other: { ...host, token: 'tok_other', default_project: { ...host.default_project, project_id: 'other_default' } } },
    }),
  );
});
afterEach(() => {
  server.stop(true);
  rmSync(cwd, { recursive: true, force: true });
});

async function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_CONFIG_FILE: configFile,
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_NO_UPDATE_CHECK: '1',
    KORTIX_TOKEN: 'tok_session',
    KORTIX_CLI_TOKEN: 'tok_session',
    KORTIX_PROJECT_ID: 'session_project',
    KORTIX_API_URL: 'http://127.0.0.1:9',
    NO_COLOR: '1',
    HOME: cwd,
    ...extraEnv,
  };
  delete env.BASH_ENV;
  const proc = Bun.spawn([...cliCommand, ...args], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), 10_000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).finally(() => clearTimeout(timer));
  return { code, stdout, stderr };
}
function link(host = 'workspace') {
  writeFileSync(
    join(cwd, '.kortix/link.json'),
    JSON.stringify({ project_id: 'workspace_project', account_id: 'account_workspace', host }),
  );
}
/** The link as this CLI writes it: the checkout's git config. `link()` writes the older file, which ship migrates in a commit of its own. */
function linkInGitConfig(host = 'workspace') {
  for (const [key, value] of [['kortix.workspace', 'workspace_project'], ['kortix.account', 'account_workspace'], ['kortix.host', host]]) {
    expect(Bun.spawnSync(['git', 'config', '--local', key, value], { cwd }).exitCode).toBe(0);
  }
}
const ship = [
  'ship',
  '--dry-run',
  '--no-verify',
  '--no-env',
  '--no-connect',
  '--origin',
  'managed',
  '-y',
];

test('ship --host syncs the workspace link, not the injected session project', async () => {
  link();
  const result = await cli([...ship, '--host', 'workspace']);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/workspace_project', auth: 'Bearer tok_workspace' }]);
  expect(result.stdout).toContain('sync');
});
test('ship without --host uses the linked stored credential, not session auth', async () => {
  link('other');
  expect((await cli(ship)).code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/workspace_project', auth: 'Bearer tok_other' }]);
});
test('unlinked ship uses the saved host default instead of creating or using the session project', async () => {
  const result = await cli(ship);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/global_default', auth: 'Bearer tok_workspace' }]);
  expect(result.stdout).toContain('global_default');
  expect(result.stdout).toContain('sync');
});

test('unlinked ship targets the named host default, not the active host default', async () => {
  const result = await cli([...ship, '--host', 'other']);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/other_default', auth: 'Bearer tok_other' }]);
});

test('unlinked ship honors explicit project before the saved default', async () => {
  const result = await cli([...ship, '--project', 'explicit_project']);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/explicit_project', auth: 'Bearer tok_workspace' }]);
});

function clearDefaults() {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  for (const host of Object.values(config.hosts)) {
    if (typeof host === 'object' && host !== null) Reflect.deleteProperty(host, 'default_project');
  }
  writeFileSync(configFile, JSON.stringify(config));
}

test('first ship without a saved default ignores session project and creates a new workspace', async () => {
  clearDefaults();
  const result = await cli(ship);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('new workspace');
  // A managed first ship sends `new_workspace: true`: no account lookup.
  expect(hits).toEqual([]);
});
test('refused creation names the existing-project link recovery command', async () => {
  clearDefaults();
  refuseCreation = true;
  const result = await cli(['ship', '--no-verify', '--no-env', '--no-connect', '--origin', 'managed', '-y']);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('HTTP 403');
  expect(result.stderr).toContain('kortix workspaces link <project_id>');
  expect(provisionBodies).toHaveLength(1);
});

test('explicit project and host override both workspace and session', async () => {
  link();
  expect((await cli([...ship, '--project', 'explicit_project', '--host', 'other'])).code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/explicit_project', auth: 'Bearer tok_other' }]);
});
test('ship refuses a foreign workspace link before any request unless a project is explicit', async () => {
  link();
  const result = await cli([...ship, '--host', 'other']);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('--workspace');
  expect(hits).toEqual([]);
});
// An older CLI's link, or a clone made with no active host, records the host url but no host name.
test.each([
  { name: '--host names another server', args: ['--host', 'elsewhere'], active: 'workspace' },
  { name: 'the active host is another server', args: [], active: 'elsewhere' },
])('ship reports a host mismatch, not a deleted workspace, when $name', async ({ args, active }) => {
  const elsewhereHits: string[] = [];
  const elsewhere = Bun.serve({
    port: 0,
    fetch(req) {
      elsewhereHits.push(new URL(req.url).pathname);
      return Response.json({ error: 'Not found' }, { status: 404 });
    },
  });
  try {
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    config.hosts.elsewhere = { ...config.hosts.workspace, url: `http://127.0.0.1:${elsewhere.port}`, token: 'tok_elsewhere' };
    config.active = active;
    writeFileSync(configFile, JSON.stringify(config));
    writeFileSync(
      join(cwd, '.kortix/link.json'),
      JSON.stringify({ project_id: 'workspace_project', account_id: 'account_workspace', host_url: `http://127.0.0.1:${server.port}` }),
    );
    const result = await cli([...ship, ...args]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Host mismatch');
    expect(result.stderr).toContain(`http://127.0.0.1:${server.port}`);
    expect(result.stderr).toContain('kortix workspaces link <id> --host elsewhere');
    expect(result.stderr).toMatch(/kortix ship --host (other|workspace)\n/);
    expect(result.stderr).not.toContain('no longer exists');
    expect(elsewhereHits).toEqual([]);
    expect(hits).toEqual([]);
  } finally {
    elsewhere.stop(true);
  }
});
test('ship prints the link fields of a host mismatch without their terminal control sequences', async () => {
  const osc52 = '\x1b]52;c;cm0gLXJmIH4=\x07';
  writeFileSync(
    join(cwd, '.kortix/link.json'),
    JSON.stringify({
      project_id: `workspace_project${osc52}`,
      account_id: 'account_workspace',
      host: 'gone\x1b[2J',
      host_url: `http://127.0.0.1:1${osc52}`,
    }),
  );
  const result = await cli([...ship, '--host', 'workspace']);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Host mismatch: this folder is linked to workspace workspace_project on host "gone" (http://127.0.0.1:1)');
  expect(result.stderr).toContain('kortix ship --host gone\n');
  expect(result.stderr).not.toContain(']52;');
  expect(result.stderr).not.toContain('[2J');
  expect(hits).toEqual([]);
});
test('ship --host to another name of the linked server still ships a link that records only its host url', async () => {
  writeFileSync(
    join(cwd, '.kortix/link.json'),
    JSON.stringify({ project_id: 'workspace_project', account_id: 'account_workspace', host_url: `http://127.0.0.1:${server.port}/v1` }),
  );
  const result = await cli([...ship, '--host', 'other']);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/workspace_project', auth: 'Bearer tok_other' }]);
});
test('ship does not fall back to session auth for an unknown host', async () => {
  const result = await cli([...ship, '--host', 'missing']);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('not logged in');
  expect(hits).toEqual([]);
});
test.each([
  { args: ['workspace_project', '--host', 'other'] },
  { args: ['--host=other', 'workspace_project'] },
])('projects link accepts host placement %j', async ({ args }) => {
  const result = await cli(['projects', 'link', ...args]);
  expect(result.code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/workspace_project', auth: 'Bearer tok_other' }]);
  expect(gitLink(cwd)).toMatchObject({
    'kortix.workspace': 'workspace_project',
    'kortix.host': 'other',
    'kortix.host-url': `http://127.0.0.1:${server.port}`,
  });
  expect(existsSync(join(cwd, '.kortix/link.json'))).toBe(false);
});
test.each([false, true])('projects use then ship pushes twice without provisioning (managed=%s)', async (managed) => {
  useLocalRepo = true;
  managedRepo = managed;
  expect(Bun.spawnSync(['git', 'init', '--bare', bareRepo]).exitCode).toBe(0);
  Bun.spawnSync(['git', 'config', 'user.name', 'Synthetic Agent'], { cwd });
  Bun.spawnSync(['git', 'config', 'user.email', 'synthetic@example.test'], { cwd });
  expect((await cli(['projects', 'use', 'chosen_project', '--host', 'workspace'])).code).toBe(0);
  const args = ['ship', '--no-verify', '--no-env', '--no-connect', '-y'];
  expect((await cli(args)).code).toBe(0);
  writeFileSync(join(cwd, 'README.md'), 'Synthetic second ship\n');
  expect((await cli(args)).code).toBe(0);
  expect(provisionBodies).toEqual([]);
  expect(onboardingBodies).toEqual([]);
  const pushed = Bun.spawnSync(['git', '--git-dir', bareRepo, 'show', 'main:README.md']);
  expect(pushed.exitCode).toBe(0);
  expect(pushed.stdout.toString()).toBe('Synthetic second ship\n');
  expect(hits.filter((hit) => hit.path === '/v1/workspaces/chosen_project')).toHaveLength(3);
});

test('ship moves an older committed .kortix/link.json into the git config and its commit deletes the file', async () => {
  useLocalRepo = true;
  expect(Bun.spawnSync(['git', 'init', '--bare', bareRepo]).exitCode).toBe(0);
  Bun.spawnSync(['git', 'config', 'user.name', 'Synthetic Agent'], { cwd });
  Bun.spawnSync(['git', 'config', 'user.email', 'synthetic@example.test'], { cwd });
  link();
  Bun.spawnSync(['git', 'add', 'kortix.yaml', '.kortix/link.json'], { cwd });
  Bun.spawnSync(['git', 'commit', '-qm', 'shipped by an older CLI'], { cwd });

  const result = await cli(['ship', '--no-verify', '--no-env', '--no-connect', '-y']);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('moved the workspace link from .kortix/link.json');
  expect(provisionBodies).toEqual([]);
  expect(gitLink(cwd)).toMatchObject({ 'kortix.workspace': 'workspace_project', 'kortix.host': 'workspace' });
  expect(existsSync(join(cwd, '.kortix'))).toBe(false);
  const pushedTree = Bun.spawnSync(['git', '--git-dir', bareRepo, 'ls-tree', '-r', '--name-only', 'main']);
  expect(pushedTree.exitCode).toBe(0);
  const pushedPaths = pushedTree.stdout.toString().split('\n').filter(Boolean);
  expect(pushedPaths).toContain('kortix.yaml');
  expect(pushedPaths.filter((path) => path.startsWith('.kortix'))).toEqual([]);
});

test.each([false, true])('first ship dismisses onboarding without failing a push when persistence is refused=%s', async (refused) => {
  refuseOnboarding = refused;
  clearDefaults();
  expect(Bun.spawnSync(['git', 'init', '--bare', bareRepo]).exitCode).toBe(0);
  expect(Bun.spawnSync(['git', 'config', 'user.name', 'Synthetic Agent'], { cwd }).exitCode).toBe(
    0,
  );
  expect(
    Bun.spawnSync(['git', 'config', 'user.email', 'synthetic@example.test'], { cwd }).exitCode,
  ).toBe(0);
  const result = await cli([
    'ship',
    '--host',
    'other',
    '--name',
    'synthetic-workspace',
    '--no-verify',
    '--no-env',
    '--no-connect',
    '--origin',
    'managed',
    '-y',
  ]);
  expect(result.code).toBe(0);
  expect(onboardingBodies).toEqual([{ completed: true }]);
  expect(provisionBodies).toEqual([
    { name: 'synthetic-workspace', new_workspace: true, seed_starter: false },
  ]);
  expect(hits.every((hit) => hit.auth === 'Bearer tok_other')).toBe(true);
  expect(hits.map((hit) => hit.path)).toEqual([
    '/v1/projects/provision',
    '/v1/workspaces/created_workspace/onboarding',
    '/v1/connectors/workspaces/created_workspace/connectors/sync',
  ]);
  const pushed = Bun.spawnSync(['git', '--git-dir', bareRepo, 'show', 'main:kortix.yaml']);
  expect(pushed.exitCode).toBe(0);
  expect(pushed.stdout.toString()).toBe('name: synthetic-workspace\n');
  // The link stays in .git/config: the pushed tree holds no .kortix/ folder.
  expect(gitLink(cwd)).toMatchObject({ 'kortix.workspace': 'created_workspace', 'kortix.host': 'other' });
  expect(existsSync(join(cwd, '.kortix/link.json'))).toBe(false);
  const pushedTree = Bun.spawnSync(['git', '--git-dir', bareRepo, 'ls-tree', '-r', '--name-only', 'main']);
  expect(pushedTree.stdout.toString().split('\n').filter((path) => path.startsWith('.kortix'))).toEqual([]);
});

test('projects use binds only the named host despite session injection', async () => {
  expect((await cli(['projects', 'use', 'workspace_project', '--host', 'other'])).code).toBe(0);
  expect(hits).toEqual([{ path: '/v1/workspaces/workspace_project', auth: 'Bearer tok_other' }]);
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  expect(config.hosts.other.default_project.project_id).toBe('workspace_project');
  expect(config.hosts.workspace.default_project.project_id).toBe('global_default');
});


test('projects clone keeps a shipped link and README clean', async () => {
  useLocalRepo = true;
  const hostUrl = `http://127.0.0.1:${server.port}`;
  const binding = JSON.stringify({
    project_id: 'workspace_project',
    account_id: 'account_workspace',
    host: 'workspace',
    host_url: hostUrl,
    linked_at: '2026-01-01T00:00:00.000Z',
  }, null, 2) + '\n';
  writeFileSync(join(cwd, '.kortix/link.json'), binding);
  writeFileSync(join(cwd, 'README.md'), 'Synthetic shipped content\n');
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  git('add', 'kortix.yaml', 'README.md', '.kortix/link.json');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-m', 'ship fixture');
  git('clone', '--bare', '.', bareRepo);

  for (const destination of ['clone-one', 'clone-two']) {
    const result = await cli(['projects', 'clone', 'workspace_project', destination, '--host', 'workspace']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Cloned Workspace');
    expect(result.stderr).not.toContain('git clone failed');
    const cloned = join(cwd, destination);
    expect(readFileSync(join(cloned, '.kortix/link.json'), 'utf8')).toBe(binding);
    expect(gitLink(cloned)).toMatchObject({ 'kortix.workspace': 'workspace_project', 'kortix.host': 'workspace' });
    expect(readFileSync(join(cloned, 'README.md'), 'utf8')).toBe('Synthetic shipped content\n');
    const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: cloned });
    expect(status.exitCode).toBe(0);
    expect(status.stdout.toString()).toBe('');
  }
});

test('inside its session, workspaces clone checks out the session branch: the only branch the Git proxy lets it push', async () => {
  useLocalRepo = true;
  const git = (dir: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  writeFileSync(join(cwd, 'README.md'), 'Synthetic\n');
  git(cwd, 'add', 'kortix.yaml', 'README.md');
  git(cwd, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-m', 'fixture');
  git(cwd, 'clone', '--bare', '.', bareRepo);
  const session = { KORTIX_PROJECT_ID: 'workspace_project', KORTIX_BRANCH_NAME: 'ses-synthetic-1' };

  const fresh = await cli(['workspaces', 'clone', 'workspace_project', 'fresh', '--host', 'workspace'], session);
  expect(fresh.code).toBe(0);
  expect(fresh.stdout).toContain('ses-synthetic-1');
  expect(git(join(cwd, 'fresh'), 'branch', '--show-current')).toBe('ses-synthetic-1');
  expect(git(join(cwd, 'fresh'), 'config', 'push.default')).toBe('current');

  // A session branch that already holds pushed work is checked out as it is, never reset.
  git(join(cwd, 'fresh'), '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '--allow-empty', '-m', 'session work');
  const tip = git(join(cwd, 'fresh'), 'rev-parse', 'HEAD');
  git(join(cwd, 'fresh'), 'push', '-q', 'origin', 'ses-synthetic-1');
  const again = await cli(['workspaces', 'clone', 'workspace_project', 'again', '--host', 'workspace'], session);
  expect(again.code).toBe(0);
  expect(git(join(cwd, 'again'), 'rev-parse', 'HEAD')).toBe(tip);

  // Another workspace's clone, or a clone outside a session, keeps its default branch.
  const other = await cli(['workspaces', 'clone', 'workspace_project', 'outside', '--host', 'workspace'], { KORTIX_BRANCH_NAME: '' });
  expect(other.code).toBe(0);
  expect(git(join(cwd, 'outside'), 'branch', '--show-current')).not.toBe('ses-synthetic-1');
});

// A product-created workspace is seeded with scaffold commits before the first
// `kortix ship`, while `kortix init` starts from its own unrelated commit. Ship
// must reconcile that seeded remote instead of surfacing a non-fast-forward
// rejection (or a manual recovery dance) as exit 1 on the customer's first ship.
test('seeded managed ship merges the seeded history and ships', async () => {
  useLocalRepo = true;
  managedRepo = true;
  link();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.test');
  writeFileSync(join(cwd, '.git/info/exclude'), '/remote.git/\n');
  git('add', 'kortix.yaml');
  git('commit', '-m', 'seed');
  git('clone', '--bare', '.', bareRepo);
  const seed = git('--git-dir', bareRepo, 'rev-parse', 'main');
  git('checkout', '--orphan', 'local');
  writeFileSync(join(cwd, 'kortix.yaml'), 'name: local-work\n');
  git('add', 'kortix.yaml');
  git('commit', '-m', 'local work');
  git('branch', '-M', 'main');
  git('add', '-A');
  git('commit', '-m', 'fixture files');
  const local = git('rev-parse', 'HEAD');

  const result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
  expect(result.code).toBe(0);
  // The pushed main carries both histories: the workspace seed and the folder.
  const pushed = git('--git-dir', bareRepo, 'rev-parse', 'main');
  expect(git('--git-dir', bareRepo, 'merge-base', '--is-ancestor', seed, pushed)).toBe('');
  expect(git('--git-dir', bareRepo, 'merge-base', '--is-ancestor', local, pushed)).toBe('');
  // The folder's files won the content conflicts: the workspace serves what the
  // customer shipped, and the seed survives only as history.
  expect(git('--git-dir', bareRepo, 'show', 'main:kortix.yaml')).toBe('name: local-work');
  expect(git('rev-parse', 'HEAD')).toBe(pushed);
  expect(git('show', 'HEAD:kortix.yaml')).toBe('name: local-work');
  expect(hits.some((hit) => hit.path.includes('/git-token'))).toBe(true);
  expect(hits.every((hit) => hit.auth === 'Bearer tok_workspace')).toBe(true);
});

test('seeded managed ship fast-forwards a folder the remote moved past', async () => {
  useLocalRepo = true;
  managedRepo = true;
  linkInGitConfig();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.test');
  writeFileSync(join(cwd, '.git/info/exclude'), '/remote.git/\n/.bun/\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('clone', '--bare', '.', bareRepo);
  // A session or teammate advanced the workspace while this folder stood still.
  const mover = mkdtempSync(join(tmpdir(), 'kortix-ship-mover-'));
  try {
    expect(Bun.spawnSync(['git', 'clone', bareRepo, mover], { stdout: 'pipe' }).exitCode).toBe(0);
    writeFileSync(join(mover, 'README.md'), 'Remote update\n');
    const commit = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: mover, stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode).toBe(0);
    };
    commit(['add', 'README.md']);
    commit(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-m', 'remote update']);
    commit(['push', 'origin', 'main']);
    const remoteTip = git('--git-dir', bareRepo, 'rev-parse', 'main');

    const result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
    expect(result.code).toBe(0);
    // The folder caught up to the workspace without losing anything, and the
    // push was a no-op rather than a non-fast-forward rejection.
    expect(git('rev-parse', 'HEAD')).toBe(remoteTip);
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('Remote update\n');
    expect(git('--git-dir', bareRepo, 'rev-parse', 'main')).toBe(remoteTip);
    expect(git('--git-dir', bareRepo, 'merge-base', '--is-ancestor', base, remoteTip)).toBe('');
  } finally {
    rmSync(mover, { recursive: true, force: true });
  }
});

test('seeded managed ship refuses to overwrite a folder file the ignore rules keep out', async () => {
  useLocalRepo = true;
  managedRepo = true;
  link();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.test');
  writeFileSync(join(cwd, '.git/info/exclude'), '/remote.git/\n/.bun/\n');
  writeFileSync(join(cwd, '.gitignore'), '.env\n');
  git('add', 'kortix.yaml', '.gitignore');
  git('commit', '-m', 'seed');
  git('clone', '--bare', '.', bareRepo);
  git('checkout', '--orphan', 'local');
  writeFileSync(join(cwd, 'kortix.yaml'), 'name: local-work\n');
  writeFileSync(join(cwd, '.gitignore'), '.env\n');
  writeFileSync(join(cwd, '.env'), 'LOCAL_SECRET=synthetic-local\n');
  git('add', 'kortix.yaml', '.gitignore');
  git('commit', '-m', 'local work');
  git('branch', '-M', 'main');
  git('add', '-A');
  git('commit', '-m', 'fixture files');
  // A tracked .env lands on the workspace remote (a teammate or an agent
  // pushed it with add -f): the merge would silently overwrite the folder's
  // ignored local file with it.
  const mover = mkdtempSync(join(tmpdir(), 'kortix-ship-mover2-'));
  try {
    expect(Bun.spawnSync(['git', 'clone', bareRepo, mover], { stdout: 'pipe' }).exitCode).toBe(0);
    writeFileSync(join(mover, '.env'), 'PLANTED=synthetic-remote\n');
    const commit = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: mover, stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode).toBe(0);
    };
    commit(['add', '-f', '.env']);
    commit(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-m', 'plant .env']);
    commit(['push', 'origin', 'main']);
    const remoteTip = git('--git-dir', bareRepo, 'rev-parse', 'main');

    const result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('keeps locally');
    expect(result.stderr).toContain('.env');
    // The local file survived untouched and nothing reached the workspace.
    expect(readFileSync(join(cwd, '.env'), 'utf8')).toBe('LOCAL_SECRET=synthetic-local\n');
    expect(git('--git-dir', bareRepo, 'rev-parse', 'main')).toBe(remoteTip);
  } finally {
    rmSync(mover, { recursive: true, force: true });
  }
});

test('seeded managed ship keeps the recovery guidance when the remote cannot be fetched', async () => {
  useLocalRepo = true;
  managedRepo = true;
  link();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.test');
  writeFileSync(join(cwd, '.git/info/exclude'), '/remote.git/\n');
  git('add', 'kortix.yaml');
  git('commit', '-m', 'seed');
  git('clone', '--bare', '.', bareRepo);
  const seed = git('--git-dir', bareRepo, 'rev-parse', 'main');
  git('checkout', '--orphan', 'local');
  writeFileSync(join(cwd, 'kortix.yaml'), 'name: local-work\n');
  git('add', 'kortix.yaml');
  git('commit', '-m', 'local work');
  git('branch', '-M', 'main');
  git('add', '-A');
  git('commit', '-m', 'fixture files');
  const local = git('rev-parse', 'HEAD');
  const realGit = Bun.which('git');
  if (!realGit) throw new Error('git required');
  const bin = join(cwd, '.git', 'test-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
if [ "$1" = fetch ]; then exit 128; fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  const extraEnv: Record<string, string> = { PATH: `${bin}:${process.env.PATH}` };

  const result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y'], extraEnv);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('kortix workspaces clone workspace_project');
  expect(result.stderr).toContain('Copy your local files');
  expect(result.stderr).toContain('not .git');
  expect(git('--git-dir', bareRepo, 'rev-parse', 'main')).toBe(seed);
  expect(git('merge-base', '--is-ancestor', local, 'HEAD')).toBe('');
  expect(git('show', 'HEAD:kortix.yaml')).toBe('name: local-work');
  expect(hits.some((hit) => hit.path.includes('/git-token'))).toBe(true);
  expect(hits.every((hit) => hit.auth === 'Bearer tok_workspace')).toBe(true);
});

test('creation dismisses onboarding even if credential resolution fails before the first push', async () => {
  clearDefaults();
  refuseCredential = true;
  const result = await cli(['ship', '--no-verify', '--no-env', '--no-connect', '--origin', 'managed', '-y']);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('credential refused');
  expect(onboardingBodies).toEqual([{ completed: true }]);
  expect(hits.map((hit) => hit.path)).toEqual([
    '/v1/projects/provision',
    '/v1/workspaces/created_workspace/onboarding',
    '/v1/workspaces/created_workspace/git-token',
  ]);
});

// KRTX-2992: POST /v1/projects accepts only GitHub repository URLs
// (normalizeRepoUrl in apps/api/src/projects/lib/serializers.ts). A first ship
// that promised to "register + push" any other origin always ended in a 400.
test.each([
  ['an existing origin remote', [] as string[]],
  ['--origin <url>', ['--origin', 'https://git.example.test/other.git']],
])('first ship refuses a non-GitHub origin before any request: %s', async (_label, extra) => {
  clearDefaults();
  if (extra.length === 0) {
    expect(
      Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://git.example.test/workspace.git'], { cwd }).exitCode,
    ).toBe(0);
  }
  const result = await cli(['ship', '--no-verify', '--no-env', '--no-connect', '-y', ...extra]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('links GitHub repositories only');
  expect(result.stderr).toContain('--origin managed');
  expect(hits).toEqual([]);
});

// 2026-11-10: a workspace declared `sandbox.templates: [{ slug: dev, ... }]`
// and shipped; nothing built `dev`, and sessions booted the platform default.
const TEMPLATE_MANIFEST = [
  'name: synthetic-workspace',
  'sandbox:',
  '  default: dev',
  '  templates:',
  '    - slug: dev',
  '      dockerfile: .kortix/sandbox/Dockerfile',
  '',
].join('\n');

async function shipManagedFolder(manifest: string) {
  useLocalRepo = true;
  managedRepo = true;
  link();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.test');
  writeFileSync(join(cwd, '.git/info/exclude'), '/remote.git/\n/.bun/\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  git('clone', '--bare', '.', bareRepo);
  writeFileSync(join(cwd, 'kortix.yaml'), manifest);
  return cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
}

test('ship starts the build of a declared sandbox template after the push and names the wait command', async () => {
  reconcileResponse = {
    status: 200,
    body: {
      templates: [
        { slug: 'dev', snapshot_name: 'kortix-tpl-dev', state: 'building', error: null, providers: [{ provider: 'platinum', state: 'missing', started: true }] },
      ],
      started: 1,
    },
  };
  const result = await shipManagedFolder(TEMPLATE_MANIFEST);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('sandbox dev build started on platinum');
  expect(result.stdout).toContain('kortix sandboxes build dev --wait');
  const paths = hits.map((hit) => hit.path);
  const pushedAt = paths.findIndex((path) => path.endsWith('/git-token'));
  const reconciledAt = paths.indexOf('/v1/workspaces/workspace_project/sandbox-templates/reconcile');
  expect(pushedAt).toBeGreaterThanOrEqual(0);
  expect(reconciledAt).toBeGreaterThan(pushedAt);
});

test('ship reports a template that is already built, and one the server could not build, without failing', async () => {
  reconcileResponse = {
    status: 200,
    body: {
      templates: [
        { slug: 'dev', snapshot_name: 'kortix-tpl-dev', state: 'ready', error: null, providers: [{ provider: 'platinum', state: 'active', started: false }] },
      ],
      started: 0,
    },
  };
  let result = await shipManagedFolder(TEMPLATE_MANIFEST);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('sandbox dev ready');

  reconcileResponse = { status: 503, body: { error: 'No sandbox template provider is enabled' } };
  writeFileSync(join(cwd, 'kortix.yaml'), `${TEMPLATE_MANIFEST}# second\n`);
  result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('sandbox build not started: No sandbox template provider is enabled');
});

test('ship on a host without the reconcile route names the build command; a manifest with no template asks nothing', async () => {
  let result = await shipManagedFolder(TEMPLATE_MANIFEST);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('this Kortix host does not build sandbox templates on ship');
  expect(result.stdout).toContain('kortix sandboxes build dev --wait');

  hits.length = 0;
  writeFileSync(join(cwd, 'kortix.yaml'), 'name: synthetic-workspace\n');
  result = await cli(['ship', '--host', 'workspace', '--no-verify', '--no-env', '--no-connect', '-y']);
  expect(result.code).toBe(0);
  expect(hits.some((hit) => hit.path.endsWith('/sandbox-templates/reconcile'))).toBe(false);
});
