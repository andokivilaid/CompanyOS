/**
 * The fake API and the box of the App source tests (Config Volume Plan P6.3):
 * the `apps-source*.test.ts` files and apps-stage.test.ts. Each
 * test runs the real CLI as a process against a fake API. The box is a
 * temporary directory: the checkout (`repo`), the project folder mount
 * (`mount`, a box's /drives/project) and the home folder (`home`).
 *
 * The workspace states are the ones the API produces. The project folder holds
 * App source only while it is live (apps/api/src/drives/project-folder.ts
 * `projectFolderLive`): the flag `config_volume` is on AND the import made the
 * folder (`metadata.project_folder.made_at`, which the project read returns).
 * - flag off: no project folder mount.
 * - flag on, not imported: no project folder mount either.
 * - flag on, imported: the session mounts the project folder
 *   (`projectFolder()`), or lists it in `skipped`, or has neither.
 * A root folder a person shared with the agent at `/Project` before the flag
 * (`sharedFolderAtProject()`) mounts at the same path with the same record in
 * the first two states: the import refuses `409 project_folder_taken` while it
 * exists. It is not the project folder.
 */
import { expect } from 'bun:test';
import { cliCommand } from './cli-command.ts';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as tar from 'tar';

export const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..', '..'), 'src', 'index.ts');
export const PROJECT = '11111111-2222-4333-8444-555555555555';
export const OTHER = '33333333-2222-4333-8444-555555555555';
export const SESSION = '22222222-3333-4444-8555-666666666666';
export const APP_ID = '99999999-8888-4777-8666-555555555555';

export const MANIFEST = [
  'apps:', '  storefront:', '    path: apps/storefront', '    type: static',
  '  crm:', '    path: apps/sales/crm', '    type: static',
  '  site:', '    path: web/dist', '    type: static', '',
].join('\n');

/** What the fake API answers. `reset()` restores the live state: flag on, imported, `/Project` mounted. */
export const api = {
  /** The workspace's flag `config_volume`. */
  flag: true,
  /** The workspace's flag `config_one_tree`: the session's folder holds the repository's files, and no project folder is used. */
  oneTree: false,
  /** The import made the project folder: the project metadata has `project_folder.made_at`. */
  imported: true,
  /** `metadata.project_folder.git_sha`: the commit the import copied. */
  importSha: 'a'.repeat(40),
  /** The mounts the session drives route answers. */
  drives: [] as Array<Record<string, unknown>>,
  /** Folders the session should have but does not mount. */
  skipped: [] as Array<Record<string, unknown>>,
  drivesStatus: 200,
  projectStatus: 200,
  liveDeployment: null as Record<string, unknown> | null,
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  uploaded: null as Uint8Array | null,
  /** Runs on each request after it is recorded: a test changes the box between two calls of the CLI. */
  onRequest: null as ((method: string, path: string) => void) | null,
  /** Answers a request before the routes below, when it returns a response: a route only one test file needs. */
  respond: null as ((method: string, path: string) => Response | null) | null,
};

export const box = { tmp: '', repo: '', mount: '', home: '' };

let server: ReturnType<typeof Bun.serve> | null = null;

/** The project folder as the drives route records it. */
export function projectFolder(readOnly = false) {
  return { driveId: 'drive-1', name: 'Project', kind: 'project', mountPath: box.mount, readOnly, subdir: '/Project' };
}

/** A root folder named Project that a person shared with the agent: the same record as the project folder. */
export const sharedFolderAtProject = () => projectFolder();

export function setUp(): void {
  box.tmp = realpathSync(mkdtempSync(join(tmpdir(), 'kortix-apps-source-')));
  box.repo = join(box.tmp, 'repo');
  box.mount = join(box.tmp, 'drives', 'project');
  box.home = join(box.tmp, 'home');
  for (const dir of [box.repo, join(box.mount, 'Apps'), box.home]) mkdirSync(dir, { recursive: true });
  Object.assign(api, {
    flag: true, oneTree: false, imported: true, importSha: 'a'.repeat(40), drives: [projectFolder()], skipped: [],
    drivesStatus: 200, projectStatus: 200, liveDeployment: null, calls: [], uploaded: null, onRequest: null, respond: null,
  });
  writeFileSync(join(box.repo, 'kortix.yaml'), MANIFEST);
}

export function tearDown(): void {
  server?.stop(true);
  server = null;
  rmSync(box.tmp, { recursive: true, force: true });
}

/** The live state without the project folder: the flag off, the import not run, no mount. */
export function flagOff(): void {
  Object.assign(api, { flag: false, imported: false, drives: [] });
}

/** The live state: the flag on, the import made the project folder, the session mounts it. */
export function live(): void {
  Object.assign(api, { flag: true, imported: true, drives: [projectFolder()] });
}

/** kortix.yaml with the static Apps `name: path`, each path a YAML double-quoted scalar. */
export function writeManifest(apps: Record<string, string>): void {
  const blocks = Object.entries(apps).flatMap(([name, path]) => [`  ${name}:`, `    path: ${JSON.stringify(path)}`, '    type: static']);
  writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', ...blocks, ''].join('\n'));
}

/** `source`, `stage` and `deploy` of `slug`, run at once: each refused with `message`, and nothing copied, deployed or uploaded. */
export async function expectAllRefused(slug: string, message: string): Promise<void> {
  const commands = [['apps', 'source', slug], ['apps', 'stage', slug], ['apps', 'deploy', '--manifest-app', slug, '--no-wait']];
  const results = await Promise.all(commands.map((args) => runCli(args)));
  for (const [index, r] of results.entries()) {
    const args = commands[index]!.join(' ');
    expect(r.code, args).not.toBe(0);
    expect(r.stdout, args).toBe('');
    expect(r.stderr, args).toContain(message);
  }
  expect(existsSync(join(box.home, '.cache'))).toBe(false);
  expect(deployCall()).toBeUndefined();
  expect(api.uploaded).toBeNull();
}

/** What a terminal acts on: C0 but the newline, DEL, C1, and the text-direction controls. */
export const TERMINAL_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

/** The CLI printed no character that a terminal acts on. */
export function expectPlain(r: { stdout: string; stderr: string }) {
  expect(r.stdout).not.toMatch(TERMINAL_CONTROL);
  expect(r.stderr).not.toMatch(TERMINAL_CONTROL);
}

export function app() {
  return {
    app_id: APP_ID, account_id: 'account_1', project_id: PROJECT, slug: 'storefront', name: 'storefront',
    url: 'https://storefront.kortix.test', access_mode: 'private', access_revision: 1, desired_state: 'running',
    active_deployment_id: api.liveDeployment ? 'dep-live' : null, machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
    last_request_at: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  };
}

export const deployment = (extra: Record<string, unknown> = {}) => ({
  deployment_id: 'dep-1', app_id: APP_ID, artifact_id: 'art-1', version: 1, status: 'ready', source_kind: 'static',
  hosting_type: 'static', hosting_provider: 'platinum', runtime_spec: {}, build_spec: {}, error_code: null, error: null,
  attempt_count: 0, created_by: 'user_1', source_session_id: null, actor_type: 'human',
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...extra,
});

const artifact = (kind: string) => ({
  artifact_id: 'art-1', project_id: PROJECT, kind, status: 'ready', image_reference: null, sha256: null,
  size_bytes: null, media_type: null, error: null, created_at: '2026-01-01T00:00:00.000Z',
});

function startServer(): string {
  server = Bun.serve({
    // The address the CLI calls. On a wildcard address, another process on the machine can take 127.0.0.1 with the same port.
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const body = req.method === 'GET' ? null : path === '/upload-bucket/source.tar.gz' ? new Uint8Array(await req.arrayBuffer()) : await req.json().catch(() => null);
      api.calls.push({ method: req.method, path, body });
      api.onRequest?.(req.method, path);
      const answered = api.respond?.(req.method, path);
      if (answered) return answered;
      const base = `/v1/workspaces/${path.startsWith(`/v1/workspaces/${OTHER}`) ? OTHER : PROJECT}`;
      if (path === base || path === `/v1/workspaces/${OTHER}`) {
        if (api.projectStatus !== 200) return Response.json({ error: 'Synthetic failure' }, { status: api.projectStatus });
        return Response.json({
          project_id: path.endsWith(OTHER) ? OTHER : PROJECT, account_id: 'account_1', name: 'Atlas', repo_url: 'https://example.test/r.git', default_branch: 'main',
          manifest_path: 'kortix.yaml', status: 'active',
          metadata: api.imported ? { project_folder: { made_at: '2026-12-01T00:00:00.000Z', git_sha: api.importSha } } : {},
          experimental: { apps: true, config_volume: api.flag, ...(api.oneTree ? { config_one_tree: true } : {}) },
          created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
        });
      }
      if (path.endsWith(`/sessions/${SESSION}/drives`)) {
        return api.drivesStatus === 200 ? Response.json({ drives: api.drives, personal: true, skipped: api.skipped }) : Response.json({ error: 'Not found' }, { status: api.drivesStatus });
      }
      if (path === `${base}/apps` && req.method === 'GET') return Response.json({ apps: [] });
      if (path === `${base}/apps` && req.method === 'POST') return Response.json(app());
      if (path === `${base}/apps/artifacts`) {
        const input = body as { kind?: string; image?: string } | null;
        if (input?.kind === 'oci_image') return Response.json({ artifact: { ...artifact('oci_image'), image_reference: input.image }, upload: null });
        return Response.json({ artifact: artifact('archive'), upload: { url: `http://127.0.0.1:${server!.port}/upload-bucket/source.tar.gz`, max_bytes: 10_000_000 } });
      }
      if (path === '/upload-bucket/source.tar.gz') {
        api.uploaded = body as Uint8Array;
        return new Response(null, { status: 200 });
      }
      if (path === `${base}/apps/artifacts/art-1/finalize`) return Response.json(artifact('archive'));
      if (path === `${base}/apps/${APP_ID}/deployments` && req.method === 'GET') return Response.json({ deployments: api.liveDeployment ? [api.liveDeployment] : [] });
      if (path === `${base}/apps/${APP_ID}/deployments`) return Response.json(deployment());
      if (path === `${base}/apps/${APP_ID}`) return Response.json(app());
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function writeConfig(apiBase: string): string {
  const path = join(box.tmp, 'config.json');
  writeFileSync(path, JSON.stringify({
    active: 'test',
    hosts: { test: { url: apiBase, token: 'tok_apps_source', user_id: 'user_1', user_email: 'user@example.test', account_id: 'account_1', logged_in_at: '2026-01-01T00:00:00.000Z' } },
  }));
  return path;
}

export interface RunOptions {
  /** The CLI runs in a session's box (KORTIX_SESSION_ID, KORTIX_PROJECT_ID set). Default true. */
  inBox?: boolean;
  /** The workspace the command targets (`--project`). Default: the box's own. */
  project?: string;
  cwd?: string;
  /** More environment for the CLI process (HOME is the box's `home`). */
  env?: Record<string, string>;
  /** A file Bun loads in the CLI process before the CLI (`bun --preload`): a test that changes the box between two calls the CLI makes. */
  preload?: string;
  /** Shell commands run before the CLI starts, in the shell that then runs it: a resource limit such as `ulimit -f`. */
  shellSetup?: string;
}

/** The environment of the CLI process: the fake API, the box's HOME and, in a box, the session. */
export function cliEnv(opts: RunOptions = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env, KORTIX_NO_UPDATE_CHECK: '1', NO_COLOR: '1', FORCE_COLOR: '0', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: writeConfig(server ? `http://127.0.0.1:${server.port}` : startServer()),
  };
  for (const key of ['KORTIX_API_URL', 'KORTIX_CLI_TOKEN', 'KORTIX_FRONTEND_URL', 'KORTIX_PROJECT_ID', 'KORTIX_TOKEN', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  Object.assign(env, { HOME: box.home }, opts.env);
  if (opts.inBox !== false) {
    env.KORTIX_SESSION_ID = SESSION;
    env.KORTIX_PROJECT_ID = PROJECT;
  }
  return env;
}

/** The real CLI as a process. */
export async function runCli(args: string[], opts: RunOptions = {}) {
  const env = cliEnv(opts);
  const command = opts.preload ? [process.execPath, '--preload', opts.preload, CLI_ENTRY] : cliCommand;
  const cli = [...command, ...args, '--project', opts.project ?? PROJECT];
  const cmd = opts.shellSetup ? ['sh', '-c', `${opts.shellSetup}; exec "$0" "$@"`, ...cli] : cli;
  const proc = Bun.spawn({ cmd, cwd: opts.cwd ?? box.repo, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 20_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

export function writeFile(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** git in `cwd`, as a synthetic author; throws on a non-zero exit. */
export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Synthetic', GIT_COMMITTER_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'agent@example.test', GIT_COMMITTER_EMAIL: 'agent@example.test' },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** The checkout as a git repository with one commit of everything in it. */
export function commitCheckout(): string {
  git(box.repo, 'init', '-q', '-b', 'main');
  git(box.repo, 'add', '-A');
  git(box.repo, 'commit', '-q', '-m', 'base');
  return git(box.repo, 'rev-parse', 'HEAD');
}

export const drivesCalls = () => api.calls.filter((c) => c.path.endsWith('/drives'));
export const deployCall = () => api.calls.find((c) => c.method === 'POST' && c.path.endsWith('/deployments'));
/** The `source_ref` the deploy sent, or null. */
export const sentRef = () => ((deployCall()?.body ?? {}) as { source_ref?: string }).source_ref ?? null;

/** The paths in the archive the deploy uploaded. */
export async function archiveEntries(): Promise<string[]> {
  if (!api.uploaded) throw new Error('nothing was uploaded');
  const file = join(box.tmp, 'uploaded.tar.gz');
  writeFileSync(file, api.uploaded);
  const entries: string[] = [];
  await tar.t({ file, onentry: (entry) => entries.push(entry.path.replace(/^\.\//, '')) });
  return entries;
}
