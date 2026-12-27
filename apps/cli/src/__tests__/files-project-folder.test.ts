/**
 * `kortix files cat` in a session's box with Drive-style access on (owner
 * decision M1, decision AD98): the repository route refuses every file that is
 * not config (403 `session_repository_access_denied`, reason
 * `git_needs_manage`), and the CLI reads the file from the session's mount of
 * the project folder instead. A config path, another refusal, a file no mount
 * holds and a run outside a box keep the refusal. `kortix agents ls` says on
 * stderr why it shows no agent list. The real CLI runs as a process against a
 * fake API. Every fixture is synthetic.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { api, box, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

const GIT_NEEDS_MANAGE = {
  error: true,
  message: 'session workspace does not allow repository access',
  status: 403,
  code: 'session_repository_access_denied',
  reason: 'git_needs_manage',
};

/** The repository route refuses every file read with `body`; /detail answers `detail`. */
function refuseFiles(body: Record<string, unknown> = GIT_NEEDS_MANAGE, detail: Response | null = null): void {
  api.respond = (method, path) => {
    if (method === 'GET' && path.endsWith('/files/content')) return Response.json(body, { status: 403 });
    if (method === 'GET' && path.endsWith('/detail')) return detail;
    if (method === 'GET' && path.endsWith('/model-defaults')) return Response.json({ platformDefault: 'synthetic-model', agentDefaults: {} });
    return null;
  };
}

beforeEach(setUp);
afterEach(tearDown);

describe('kortix files cat in view mode reads the project folder mount', () => {
  test('a workspace file the repository route refuses prints from /drives/project: memory/ from /Project/Memory, apps/<x>/ from /Project/Apps/<x>, any other path from /Project/<path>', async () => {
    refuseFiles();
    writeFile(join(box.mount, 'Memory', 'notes.md'), '# Synthetic notes\n');
    writeFile(join(box.mount, 'Apps', 'site', 'index.html'), '<p>synthetic</p>\n');
    writeFile(join(box.mount, 'blog', 'bin', 'run.sh'), 'echo synthetic\n');
    const notes = await runCli(['files', 'cat', 'memory/notes.md']);
    expect([notes.code, notes.stdout, notes.stderr]).toEqual([0, '# Synthetic notes\n', '']);
    expect((await runCli(['files', 'cat', 'apps/site/index.html'])).stdout).toBe('<p>synthetic</p>\n');
    const json = await runCli(['files', 'cat', 'blog/bin/run.sh', '--json']);
    expect([json.code, JSON.parse(json.stdout)]).toEqual([0, { path: 'blog/bin/run.sh', ref: null, content: 'echo synthetic\n', drive_path: '/Project/blog/bin/run.sh' }]);
  });

  test('the refusal stands for a config path, another refusal, a missing file, a path out of the folder, a --ref, and outside a box', async () => {
    writeFile(join(box.mount, 'agents', 'x.yaml'), 'synthetic\n');
    writeFile(join(box.mount, 'Memory', 'notes.md'), '# Synthetic notes\n');
    writeFile(join(box.tmp, 'drives', 'secret.md'), 'outside\n');
    refuseFiles();
    for (const args of [['files', 'cat', 'agents/x.yaml'], ['files', 'cat', 'memory/absent.md'], ['files', 'cat', '../secret.md'], ['files', 'cat', 'memory/notes.md', '--ref', 'main']]) {
      const r = await runCli(args);
      expect([r.code, r.stdout], args.join(' ')).toEqual([1, '']);
      expect(r.stderr, args.join(' ')).toContain('does not allow repository access');
    }
    const outside = await runCli(['files', 'cat', 'memory/notes.md'], { inBox: false });
    expect([outside.code, outside.stdout]).toEqual([1, '']);
    // A refusal that is not view mode's (a session whose agent lacks the git read): a grant fixes it, the mount does not.
    refuseFiles({ ...GIT_NEEDS_MANAGE, reason: undefined });
    const other = await runCli(['files', 'cat', 'memory/notes.md']);
    expect([other.code, other.stdout]).toEqual([1, '']);
  });
});

describe('kortix agents ls', () => {
  test('a refused /detail prints why the agent list is missing, on stderr; the model defaults still print', async () => {
    refuseFiles(GIT_NEEDS_MANAGE, Response.json(GIT_NEEDS_MANAGE, { status: 403 }));
    const r = await runCli(['agents', 'ls']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('synthetic-model');
    expect(r.stderr).toContain("The workspace's agents could not be read (403 session workspace does not allow repository access)");
  });

  test('an API with no /detail (404) prints no warning', async () => {
    refuseFiles(GIT_NEEDS_MANAGE, Response.json({ error: 'not found' }, { status: 404 }));
    const r = await runCli(['agents', 'ls']);
    expect([r.code, r.stderr]).toEqual([0, '']);
  });
});
