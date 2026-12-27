/**
 * End-to-end proof of the push gate, driven by a REAL `git push` process.
 *
 * The unit tests cover the parser and the policy in isolation. This one covers
 * what neither can: that the bytes the proxy writes back are bytes git accepts,
 * and that a refusal reaches the user as a git rejection rather than a broken
 * transport. Both protocol traps this file guards against were live bugs found
 * against git 2.39.1 — a missing sideband band byte (`bad band #117`) and a
 * pkt-line length counted in characters instead of bytes.
 *
 * The whole path runs for real: git's own wire protocol, the real Hono app, the
 * real parser, the real policy. Only the authorization verdict and the upstream
 * are stood in for, because neither is what this test is about.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { MAX_COMMAND_SECTION_BYTES } from './receive-pack';

const PROJECT_ID = 'b06a70f1-be0a-4fd0-b052-26fffb92713f';
const SESSION_ID = '9bf3acd4-85bc-46fe-a938-e61404e00270';
const DEFAULT_BRANCH = 'main';

/** Swapped per test to impersonate each class of credential. */
let principal: any = { kind: 'user', userId: 'user-1' };
/** The agent grant the scope resolver reads; null = an ungoverned project. */
let agentGrant: any = null;
/** The agent the credential acts as, whatever its principal (a workspace key minted for an agent). */
let actingAgentGrant: any = null;
/** The agents the boundary was asked about, and its answer: an agent may not configure every agent. */
const boundaryAsked: string[] = [];
/** The account of the project the push authorizes against; swapped per test. */
let accountId = 'acc-1';
/** Refs the fake upstream actually received — empty means nothing was forwarded. */
let upstreamReceived: string[] = [];
/** The byte count and sha256 of every receive-pack body the fake upstream received. */
let upstreamBodies: Array<{ bytes: number; sha: string }> = [];
/** The body of the last push the fake upstream received. */
let lastUpstreamBody = '';
/** Every upstream request with the client port of the connection it rode. */
let upstreamConnections: Array<{ method: string; path: string; port: number }> = [];
/** Runs once the upstream has read a whole receive-pack body, before it answers. */
let onUpstreamBody: (() => void) | null = null;
/** Awaited by the upstream before it answers a receive-pack: a test holds the answer here. */
let upstreamAnswerHold: Promise<void> | null = null;

/** The byte count of every join the proxy made (shared/join-chunks.ts). */
let joinedBytes: number[] = [];
const realJoin = await import('../shared/join-chunks');
// Kept before the mock: the mock replaces the export on the module itself.
const realJoinChunks = realJoin.joinChunks;
mock.module('../shared/join-chunks', () => ({
  ...realJoin,
  joinChunks: (chunks: Uint8Array[], total: number) => {
    joinedBytes.push(total);
    return realJoinChunks(chunks, total);
  },
}));

/** What IAM answers for a human's ref-scope question; swapped per test. */
let iamAllowsHuman = true;
const realActor = await import('../iam/actor');
mock.module('../iam/actor', () => ({ ...realActor, actorForToken: async () => ({ userId: 'u1' }) }));
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({
  ...realAuthorize,
  authorize: async () => ({ allowed: iamAllowsHuman }),
}));

// The transport fixture has no database. Writer serialization and stale
// authorization are exercised against PostgreSQL in git-migration-lock.integration.test.ts.
// Here the stand-in records whether the migration lock is held when the pack
// reaches the upstream, and can play a migration that holds it.
let migrating = false;
let lockHeld = false;
let lockHeldAtUpstream: boolean[] = [];
class GitMigrationBusyError extends Error {}
mock.module('../projects/lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => {
    if (migrating) throw new GitMigrationBusyError('Repository migration in progress; retry later');
    lockHeld = true;
    try { return await action(); } finally { lockHeld = false; }
  },
  GitMigrationBusyError,
}));
const realDb = await import('../shared/db');
/** The repository the project row names now; a test moves it to play a cutover. */
let currentRepoUrl: string | undefined;
let cutoverDuringPush = false;
mock.module('../shared/db', () => ({ ...realDb, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: currentRepoUrl, metadata: {} }] }) }),
} }));

const realProjects = await import('../projects');
const realPolicies = await import('../connectors/project-policies');
mock.module('../connectors/project-policies', () => ({
  ...realPolicies,
  // Only the agent the boundary test names is refused here; every other call decides as before.
  decideAgentBoundaryFor: async (...args: Parameters<typeof realPolicies.decideAgentBoundaryFor>) => {
    if (args[1]?.agent !== 'key-agent') return realPolicies.decideAgentBoundaryFor(...args);
    boundaryAsked.push(args[1].agent);
    return { action: 'block', source: 'boundary' };
  },
}));

mock.module('../projects', () => ({
  ...realProjects,
  authorizeGitProxy: async () => ({
    ok: true,
    principal,
    // The real `authorizeGitProxy` resolves the session's agent grant and
    // surfaces it here; the receive-pack route then places it on the request
    // context for the ref-scope resolver. The test must NOT inject the grant
    // through a host middleware, or it would mask the exact plumbing under test.
    agentGrant,
    actingAgentGrant,
    project: {
      projectId: PROJECT_ID,
      accountId,
      defaultBranch: DEFAULT_BRANCH,
      metadata: {},
    },
  }),
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));
// A push to another branch marks the session that owns it, a database write.
// This file has no database: the write is stood in for here and proven in
// integration-change-request-automerge-foreign-push-http.test.ts.
//
// Whether the workspace is served from its config volume, and the paths each
// ref of a push changes, are stood in for too (the volume head is a database
// row, the paths come from the pack in a quarantine over the mirror): proven
// against Postgres and `git http-backend` in
// integration-config-volume-push-refusal.test.ts. The path classification
// (`refusedServedConfigPaths`) stays real; the test counts the paths it gets.
/** The served rule the gate reads; null = git serves the workspace. */
let servedRule: { projectId: string; rules: { manifestPath: string } | null } | null = null;
/** The changed paths per ref the stand-in answers; null = the pack could not be read; a null ref = undecided. */
let changedPaths: Map<string, string[] | null> | null = new Map();
/** Every path read the gate asked for, as the refs it named. */
let pathReads: string[][] = [];
/** The ref updates of every path read, as the stand-in received them. */
let pathReadUpdates: Array<Array<{ ref: string; oldSha: string; newSha: string }>> = [];
/** Runs inside each path read with the pack the gate handed over: a test looks at what the push holds here. */
let onPathRead: ((pack: unknown) => void) | null = null;
/** Awaited inside each path read: a test holds pushes in the check (with their pack read) here. */
let pathReadHold: Promise<void> | null = null;
/** How many paths the gate classified, summed over its calls of `refusedServedConfigPaths`. */
let classifiedPaths = 0;
/**
 * The pack each manifest check of a default-branch push received, as its bytes
 * when the check ran. Null: the real check and the real project load run. The
 * manifest check itself is proven in push-manifest-check.test.ts; its stand-in
 * records the pack the gate hands it, and finds no error.
 */
let manifestChecks: string[] | null = null;
const realSurface = await import('../projects/surface');
// Kept before the mock: the mock replaces the export on the module itself.
const realRefusedServedConfigPaths = realSurface.refusedServedConfigPaths;
const realPushedManifestSyntaxError = realSurface.pushedManifestSyntaxError;
mock.module('../projects/surface', () => ({
  ...realSurface,
  markForeignSessionBranchPush: async () => 0,
  pushedManifestSyntaxError: async (...args: Parameters<typeof realPushedManifestSyntaxError>) => {
    if (!manifestChecks) return realPushedManifestSyntaxError(...args);
    const pack = args[2];
    manifestChecks.push(Buffer.concat('chunks' in pack ? pack.chunks : [pack]).toString('latin1'));
    return null;
  },
  servedConfigWriteRule: async () => servedRule,
  refusedServedConfigPaths: (rule: Parameters<typeof realRefusedServedConfigPaths>[0], paths: readonly string[]) => {
    classifiedPaths += paths.length;
    return realRefusedServedConfigPaths(rule, paths);
  },
  pushedChangedPathsByRef: async (_project: unknown, updates: Array<{ ref: string; oldSha: string; newSha: string }>, pack: unknown) => {
    pathReads.push(updates.map((u) => u.ref));
    pathReadUpdates.push(updates.map(({ ref, oldSha, newSha }) => ({ ref, oldSha, newSha })));
    onPathRead?.(pack);
    if (pathReadHold) await pathReadHold;
    return changedPaths;
  },
}));
const realGitLib = await import('../projects/lib/git');
// Served and manifest-check tests only: every other test keeps the real load (no project in this fixture's database).
mock.module('../projects/lib/git', () => ({
  ...realGitLib,
  loadGitProject: async (args: Parameters<typeof realGitLib.loadGitProject>[0]) =>
    servedRule || manifestChecks ? args.row : realGitLib.loadGitProject(args),
}));

const { gitProxyApp, __resetGitProxyMemosForTests } = await import('./index');
const { parseReceivePackCommands } = await import('./receive-pack');
/** The pack buffer budget and the push body deadlines; null before they exist (a test then fails on its own assertion). */
const budget = await import('./push-buffer-budget').catch(() => null);
const deadlines = await import('./push-body').catch(() => null);

const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
/** Stand-in tip for every ref the fake upstream advertises. */
const REMOTE_SHA = 'c'.repeat(39) + '7';

let proxyServer: ReturnType<typeof Bun.serve>;
let upstreamServer: ReturnType<typeof Bun.serve>;
let upstreamUrl = '';
let proxyBase = '';
let workdir = '';

beforeAll(async () => {
  // Stands in for GitHub: advertises one ref, accepts any push, records it.
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      upstreamConnections.push({ method: req.method, path: url.pathname, port: server.requestIP(req)?.port ?? -1 });
      if (url.pathname.endsWith('/info/refs')) {
        // Advertise the refs the tests operate on. An "empty repository"
        // advertisement would make git refuse a delete client-side ("remote ref
        // does not exist") and the push would never reach the gate under test.
        const advertised = [
          'refs/heads/main',
          'refs/heads/feature',
          `refs/heads/${SESSION_ID}`,
        ];
        // `delete-refs` is REQUIRED for the delete cases to reach the server at
        // all: without it git rejects a deletion client-side, and a test that
        // asserts only "[remote rejected]" would pass while exercising nothing.
        // `push-options` lets `git push -o` send an option section; git sends
        // none without `-o`.
        const caps =
          'report-status report-status-v2 delete-refs side-band-64k ofs-delta push-options object-format=sha1';
        const body =
          pkt('# service=git-receive-pack\n') +
          '0000' +
          advertised
            .map((ref, i) =>
              pkt(i === 0 ? `${REMOTE_SHA} ${ref}\0${caps}\n` : `${REMOTE_SHA} ${ref}\n`),
            )
            .join('') +
          '0000';
        return new Response(body, {
          headers: { 'content-type': 'application/x-git-receive-pack-advertisement' },
        });
      }
      lockHeldAtUpstream.push(lockHeld);
      if (cutoverDuringPush) currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
      const received = new Uint8Array(await req.arrayBuffer());
      upstreamBodies.push({ bytes: received.length, sha: createHash('sha256').update(received).digest('hex') });
      lastUpstreamBody = Buffer.from(received).toString('latin1');
      onUpstreamBody?.();
      if (upstreamAnswerHold) await upstreamAnswerHold;
      // The proxy's own parser: git sends every command after the first without a newline.
      const parsedBody = parseReceivePackCommands(received);
      const refs = parsedBody.status === 'ok' ? parsedBody.updates.map((u) => u.ref) : [];
      upstreamReceived.push(...refs);
      const inner = pkt('unpack ok\n') + refs.map((r) => pkt(`ok ${r}\n`)).join('') + '0000';
      const framed = Buffer.concat([
        Buffer.from(
          (Buffer.byteLength(inner) + 5).toString(16).padStart(4, '0') + '\x01',
          'latin1',
        ),
        Buffer.from(inner, 'latin1'),
        Buffer.from('0000', 'latin1'),
      ]);
      return new Response(framed, {
        headers: { 'content-type': 'application/x-git-receive-pack-result' },
      });
    },
  });
  upstreamUrl = `http://127.0.0.1:${upstreamServer.port}/upstream.git`;

  // The receive-pack route must place the grant it got from `authorizeGitProxy`
  // onto the request context — the same contract the ordinary auth middleware
  // fulfills on every non-git route. A parent app that injected the grant here
  // would hide a missing `c.set('agentGrant', …)` in the route, so mount the
  // app without one and let the route under test do the work.
  const host = new Hono();
  host.route('/', gitProxyApp);
  proxyServer = Bun.serve({ port: 0, fetch: (req) => host.fetch(req) });
  proxyBase = `http://127.0.0.1:${proxyServer.port}/${PROJECT_ID}.git`;

  // A real local repo with real commits to push.
  workdir = mkdtempSync(join(tmpdir(), 'kortix-gate-'));
  await git(['init', '-q', '-b', DEFAULT_BRANCH, '.']);
  for (const n of [1, 2]) {
    await Bun.write(join(workdir, `f${n}.txt`), `line ${n}\n`);
    await git(['add', '-A']);
    await git(['-c', 'user.email=t@k.ai', '-c', 'user.name=t', 'commit', '-qm', `c${n}`]);
  }
  await git(['remote', 'add', 'origin', proxyBase]);
});

afterAll(() => {
  proxyServer?.stop(true);
  upstreamServer?.stop(true);
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

/**
 * Always ASYNC. `spawnSync` would block this thread, and `Bun.serve` answers on
 * the same event loop — a synchronous git process and the proxy it is talking
 * to deadlock each other instantly.
 */
async function git(args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: workdir,
    stdout: 'pipe',
    stderr: 'pipe',
    // Never let git block on a credential prompt inside a test.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: `${stdout}${stderr}` };
}

/**
 * Run a real `git push` and return what the user would see.
 *
 * The credential is a real Basic header in the shape the proxy parses (token in
 * the password slot); the VERDICT it produces is mocked, but the proxy's own
 * `authorize()` still refuses a request with no Authorization header at all, so
 * the header has to be here.
 */
async function push(...args: string[]): Promise<{ code: number; output: string }> {
  upstreamReceived = [];
  __resetGitProxyMemosForTests();
  const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
  return git(['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', ...args]);
}

describe('a session principal', () => {
  beforeAll(() => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
  });

  test('is refused pushing the default branch, as a git rejection', async () => {
    const { code, output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).not.toBe(0);
    // The native git rejection shape — not a transport error.
    expect(output).toContain('[remote rejected]');
    // git renders the SHORT ref name in this line, not the fully-qualified one.
    expect(output).toContain('main -> main');
    expect(output).toContain('own branch');
    // Neither of the protocol traps this guards against.
    expect(output).not.toContain('bad band');
    expect(output).not.toContain('bad line length');
    expect(output).not.toContain('hung up unexpectedly');
    // Nothing was forwarded: the pack never left the client.
    expect(upstreamReceived).toEqual([]);
  });

  test('is refused pushing another session branch', async () => {
    const { code, output } = await push('--force', 'origin', `HEAD:refs/heads/${'1'.repeat(8)}-other`);
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(upstreamReceived).toEqual([]);
  });

  test('is refused deleting another branch', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    // The reason proves the refusal came from OUR gate. Without it, git's own
    // client-side refusal would satisfy `[remote rejected]` just as well.
    expect(output).toContain('own branch');
    expect(upstreamReceived).toEqual([]);
  });

  test('deleting the default branch hits the structural floor, not the session rule', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });

  test('the refusal names the branch it MAY push, so an agent can recover', async () => {
    const { output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(output).toContain(SESSION_ID);
    expect(output).toContain('change request');
  });

  test('CAN push its own branch, and the pack reaches the upstream', async () => {
    const { code, output } = await push('--force', 'origin', `HEAD:refs/heads/${SESSION_ID}`);
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual([`refs/heads/${SESSION_ID}`]);
  });

  test('a mixed push is refused whole — no partial forward', async () => {
    const { code, output } = await push(
      '--force',
      'origin',
      `HEAD:refs/heads/${SESSION_ID}`,
      'HEAD:refs/heads/main',
    );
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    // The allowed ref must NOT have been forwarded on its own: the pack is one
    // stream and cannot be split.
    expect(upstreamReceived).toEqual([]);
    // So git reports it rejected too, with how to land it: a report of `ok`
    // made git print it as pushed and move its remote-tracking ref.
    const lines = output.split('\n').filter((line) => line.includes(' -> '));
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.includes('[remote rejected]'))).toBe(true);
    expect(output).toContain(`HEAD -> ${SESSION_ID} (not pushed: another ref in this push was refused; push this ref on its own)`);
  });

  test('a push of 300 refused refs gets one rejection line per ref, not a protocol error', async () => {
    // Each ref name is over 200 characters, so the report of 300 refused refs
    // is over 64 KiB whatever the reason: more than one sideband packet holds.
    const refs = Array.from({ length: 300 }, (_, i) => `refs/heads/refused-${String(i).padStart(3, '0')}-${'x'.repeat(190)}`);
    const { code, output } = await push('origin', ...refs.map((ref) => `HEAD:${ref}`));
    expect(code).not.toBe(0);
    expect(output).not.toContain('protocol error');
    const rejected = output.split('\n').filter((line) => line.includes('[remote rejected]'));
    // One line per ref, each naming its own ref and the gate's reason.
    expect(rejected).toHaveLength(300);
    expect(new Set(rejected.map((line) => line.match(/refused-(\d{3})-/)?.[1])).size).toBe(300);
    expect(rejected.every((line) => line.includes('own branch'))).toBe(true);
    expect(upstreamReceived).toEqual([]);
  }, 60_000);
});

describe('a user principal', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    iamAllowsHuman = true;
  });

  test('CAN push the default branch — `kortix ship` on main still works', async () => {
    const { code } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
  });

  test("a workspace key minted for an agent is decided by the agent boundary: pushing the default branch is refused", async () => {
    actingAgentGrant = { agent: 'key-agent', permissions: 'all', connectors: 'all' };
    boundaryAsked.length = 0;
    try {
      const { code, output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
      expect(code).not.toBe(0);
      expect(output).toContain("could change another agent's config unchecked");
      expect(upstreamReceived).toEqual([]);
      expect(boundaryAsked).toEqual(['key-agent']);
    } finally {
      actingAgentGrant = null;
    }
  });

  test('CAN push and delete an ordinary branch', async () => {
    expect((await push('--force', 'origin', 'HEAD:refs/heads/feature')).code).toBe(0);
    const { code } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
  });

  test('WITHOUT project.gitops.ref.delete, cannot delete even an ordinary branch', async () => {
    // `project.gitops.push` authorizes a push, not a deletion: a branch is
    // frequently someone else's, and the delete is not recoverable from the
    // client that issued it. `manager` is seeded with the leaf, so a manager is
    // unaffected; this is a plain member with push rights.
    await push('--force', 'origin', 'HEAD:refs/heads/revokable');
    iamAllowsHuman = false;
    try {
      const { code, output } = await push('origin', '--delete', 'refs/heads/revokable');
      expect(code).not.toBe(0);
      expect(output).toContain('[remote rejected]');
      expect(upstreamReceived).toEqual([]);
    } finally {
      iamAllowsHuman = true;
    }
  });

  test('is refused deleting the default branch', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });
});

// The gate reads a push to the default branch whole and walks past its
// push-option section to the pack the manifest check reads.
describe('the push-option section of a push to the default branch', () => {
  /** A pack header: signature, version 2, zero objects. */
  const PACK = 'PACK\x00\x00\x00\x02\x00\x00\x00\x00';
  const NONE_HELD = { total: 0, accounts: 0 };

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });
  beforeEach(() => {
    upstreamReceived = [];
    manifestChecks = [];
  });
  afterEach(() => {
    manifestChecks = null;
  });

  /** POST a push of main by hand with `afterCommands` after its command section: git never sends a malformed one. */
  async function postReceivePack(afterCommands: string): Promise<{ status: number; text: string }> {
    __resetGitProxyMemosForTests();
    const command = `${REMOTE_SHA} ${'d'.repeat(40)} refs/heads/main\0 report-status-v2 side-band-64k push-options object-format=sha1\n`;
    const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
    const res = await fetch(`${proxyBase}/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-git-receive-pack-request' },
      body: Buffer.from(pkt(command) + '0000' + afterCommands, 'latin1'),
    });
    return { status: res.status, text: await res.text() };
  }

  test('a real push with push options reaches the upstream, and the check gets the pack after the options', async () => {
    const { code } = await push('-o', 'ci.skip', '--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
    expect(lastUpstreamBody).toContain('ci.skip');
    expect(manifestChecks).toHaveLength(1);
    const pack = manifestChecks![0]!;
    expect(pack.startsWith('PACK')).toBe(true);
    // The pack is the tail of the forwarded body, which carries the option section unchanged.
    expect(lastUpstreamBody.endsWith(pack)).toBe(true);
    expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
  });

  test('a real push without push options hands the check its pack as before', async () => {
    const { code } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(manifestChecks).toHaveLength(1);
    const pack = manifestChecks![0]!;
    expect(pack.startsWith('PACK')).toBe(true);
    expect(lastUpstreamBody.endsWith(pack)).toBe(true);
  });

  test('a hand-written push with a valid option section reaches the upstream', async () => {
    const res = await postReceivePack(pkt('ci.skip') + '0000' + PACK);
    expect(res.status).toBe(200);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
    expect(manifestChecks).toEqual([PACK]);
  });

  for (const [rule, afterCommands] of [
    ['a push-option header that is not four hex digits', '04zz' + '0000' + PACK],
    ['a push-option length below 4', '0003' + '0000' + PACK],
    ['a signed push-option length', '-004' + '0000' + PACK],
    ['an invalid push-option header after a valid one', '0004' + '-004' + '0000' + PACK],
  ] as const) {
    test(`refuses ${rule} with 400; nothing is checked or forwarded`, async () => {
      const res = await postReceivePack(afterCommands);
      expect(res).toEqual({ status: 400, text: 'malformed pkt-line length' });
      expect(manifestChecks).toEqual([]);
      expect(upstreamReceived).toEqual([]);
      expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
    });
  }

  test('refuses a body that ends inside the push-option section with 400', async () => {
    const res = await postReceivePack(pkt('ci.skip'));
    expect(res).toEqual({ status: 400, text: 'truncated push-option section' });
    expect(manifestChecks).toEqual([]);
    expect(upstreamReceived).toEqual([]);
  });
});

describe('a push and a Git migration (KRTX-5409)', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1' };
  });

  test('the pack streams to the upstream after the migration lock is released', async () => {
    lockHeldAtUpstream = [];
    expect((await push('--force', 'origin', 'HEAD:refs/heads/feature')).code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    expect(lockHeldAtUpstream).toEqual([false]);
  });

  test('a cutover that commits while the push is in flight reports the push as failed', async () => {
    cutoverDuringPush = true;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/feature');
      // The pack reached the retained source, but the client must push again to the new remote.
      expect(upstreamReceived).toEqual(['refs/heads/feature']);
      expect(code).not.toBe(0);
      expect(output).toContain('409');
    } finally {
      cutoverDuringPush = false;
      currentRepoUrl = undefined;
    }
  });

  test('while a migration holds the lock, the push is refused and nothing is forwarded', async () => {
    migrating = true;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/feature');
      expect(code).not.toBe(0);
      expect(output).toContain('409');
      expect(upstreamReceived).toEqual([]);
    } finally { migrating = false; }
  });
});

describe('a session GRANTED project.gitops.ref.any', () => {
  beforeAll(() => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = { agent: 'main', permissions: ['project.gitops.ref.any'] };
  });
  afterAll(() => {
    agentGrant = null;
  });

  test('cannot push another branch when IAM denies the granted scope', async () => {
    iamAllowsHuman = false;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/shared');
      expect(code).not.toBe(0);
      expect(output).toContain('[remote rejected]');
      expect(upstreamReceived).toEqual([]);
    } finally {
      iamAllowsHuman = true;
    }
  });

  test('CAN push another branch — the scope is what makes it deliberate', async () => {
    const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/shared');
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/shared']);
  });

  test('is STILL refused deleting the default branch — a floor no grant lifts', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });

  test('is STILL refused deleting another branch — that needs the delete scope', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(upstreamReceived).toEqual([]);
  });
});

// An upstream may answer a push before it has read the whole body (a
// rejection, a size limit). Bun's fetch then pools the socket while the body is
// still in flight, and the next request to that host (any project's) is written
// onto it and fails to parse: the local-git fixture showed exactly this as a
// bare 400 (GH-17 / AGP-10, 2026-09-23). A push therefore never shares its
// upstream connection with a later request.
describe('the upstream connection of a push', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });

  test('is never reused by the next upstream request', async () => {
    upstreamConnections = [];
    const pushed = await push('--force', 'origin', 'HEAD:refs/heads/feature');
    expect(pushed.code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    // This fake upstream advertises receive-pack only: a second push's ref
    // discovery is the next upstream request.
    const again = await push('origin', '--delete', 'refs/heads/feature');
    expect(again.code).toBe(0);

    const pushIndex = upstreamConnections.findIndex(
      (c) => c.method === 'POST' && c.path.endsWith('/git-receive-pack'),
    );
    expect(pushIndex).toBeGreaterThanOrEqual(0);
    const pushPort = upstreamConnections[pushIndex]!.port;
    const later = upstreamConnections.slice(pushIndex + 1);
    expect(later.length).toBeGreaterThan(0);
    expect(later.filter((c) => c.port === pushPort)).toEqual([]);
  });
});


// A workspace served from its config volume keeps its config there: a push
// that changes a config path on ANY ref is refused, and the reason names the
// command to use instead. Content still flows through git.
describe('a workspace served from its config volume', () => {
  const own = `refs/heads/${SESSION_ID}`;
  beforeAll(() => {
    agentGrant = null;
    iamAllowsHuman = true;
  });
  afterAll(() => {
    servedRule = null;
    changedPaths = new Map();
  });
  const serve = (paths: Record<string, string[] | null> | null) => {
    servedRule = { projectId: PROJECT_ID, rules: { manifestPath: 'kortix.yaml' } };
    changedPaths = paths ? new Map(Object.entries(paths)) : null;
    pathReads = [];
    pathReadUpdates = [];
  };

  test("the path read gets the push's real old and new commit of each ref", async () => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    serve({ [own]: ['notes.md'] });
    const head = (await git(['rev-parse', 'HEAD'])).output.trim();
    const { code } = await push('--force', 'origin', `HEAD:${own}`);
    expect(code).toBe(0);
    // The fake upstream advertises REMOTE_SHA for the session's branch: git sends it as the old tip.
    expect(pathReadUpdates).toEqual([[{ ref: own, oldSha: REMOTE_SHA, newSha: head }]]);
  });

  /** `n` commits on top of HEAD that HEAD does not move to (`git commit-tree`): distinct new tips for one push. */
  async function distinctTips(n: number): Promise<string[]> {
    const tips: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const made = await git(['-c', 'user.email=t@k.ai', '-c', 'user.name=t', 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', `tip ${i}`]);
      tips.push(made.output.trim());
    }
    return tips;
  }

  test('17 refs pushed from one commit read their paths once (deduplicated by old and new commit)', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({});
    const refspecs = Array.from({ length: 17 }, (_, i) => `HEAD:refs/heads/same-${i}`);
    const { code } = await push('origin', ...refspecs);
    expect(code).toBe(0);
    expect(pathReads).toHaveLength(1);
    expect(pathReads[0]).toHaveLength(1);
    expect(upstreamReceived).toHaveLength(17);
  });

  // Many refs of one (old, new) pair are read once, and their paths are
  // classified once: each changed path at most once, however many refs share it.
  test('1,000 new refs pushed from one commit classify each changed path once: forwarded for content, every ref refused for a config path', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    const refs = Array.from({ length: 1_000 }, (_, i) => `refs/heads/one-commit-${i}`);
    const content = Array.from({ length: 1_000 }, (_, i) => `notes/${i}.md`);
    const refspecs = refs.map((ref) => `HEAD:${ref}`);

    serve(Object.fromEntries(refs.map((ref) => [ref, content])));
    classifiedPaths = 0;
    const forwarded = await push('origin', ...refspecs);
    expect(forwarded.code).toBe(0);
    expect(upstreamReceived).toHaveLength(1_000);
    expect(pathReads.map((read) => read.length)).toEqual([1]);
    expect(classifiedPaths).toBeLessThanOrEqual(content.length);

    // 200 refs here: the refusal report goes back in one sideband packet (`encodeReportStatus`), at most 64 KiB.
    serve(Object.fromEntries(refs.map((ref) => [ref, [...content, 'kortix.yaml']])));
    classifiedPaths = 0;
    const refused = await push('origin', ...refspecs.slice(0, 200));
    expect(refused.code).not.toBe(0);
    expect(refused.output.split('(refused: kortix.yaml)')).toHaveLength(201);
    expect(upstreamReceived).toEqual([]);
    expect(classifiedPaths).toBeLessThanOrEqual(content.length + 1);
  }, 30_000);

  test('over 16 distinct moved refs and the default branch unmoved: forwarded with no pack read and no path read', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({});
    const tips = await distinctTips(17);
    const { code } = await push('origin', ...tips.map((sha, i) => `${sha}:refs/heads/many-${i}`));
    expect(code).toBe(0);
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toHaveLength(17);
  });

  test('over 16 distinct moved refs with the default branch among them: refused with its own reason and no path read', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({});
    const tips = await distinctTips(16);
    const { code, output } = await push('--force', 'origin', ...tips.map((sha, i) => `${sha}:refs/heads/many-${i}`), `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).not.toBe(0);
    expect(output).toContain('more than the proxy checks for config changes; push main on its own');
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual([]);
  });

  test("refuses a session's push of its own branch that changes kortix.yaml, naming `kortix config push`", async () => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    serve({ [own]: ['kortix.yaml', 'notes.md'] });
    const { code, output } = await push('--force', 'origin', `HEAD:${own}`);
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(output).toContain('served_from_config_volume');
    expect(output).toContain('"kortix config push", or rebase onto the current main if not your change (refused: kortix.yaml)');
    expect(pathReads).toEqual([[own]]);
    expect(upstreamReceived).toEqual([]);
  });

  test("forwards a session's push of its own branch that changes only content", async () => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    serve({ [own]: ['notes.md', 'memory/today.md'] });
    const { code, output } = await push('--force', 'origin', `HEAD:${own}`);
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual([own]);
  });

  test("refuses a person's push of the default branch that changes a skill, with the same reason", async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({ 'refs/heads/main': ['skills/synthetic/SKILL.md'] });
    const { code, output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).not.toBe(0);
    expect(output).toContain('"kortix config push" (refused: skills/synthetic/SKILL.md)');
    expect(upstreamReceived).toEqual([]);
  });

  test('refuses a two-ref push whole when one ref changes config: nothing is forwarded', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({ 'refs/heads/feature': ['notes.md'], 'refs/heads/main': ['kortix.yaml'] });
    const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/feature', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).not.toBe(0);
    expect(output).toContain('feature (not pushed: another ref of this push was refused)');
    expect(output).toContain('(refused: kortix.yaml)');
    // One path read for the whole push, naming both refs (git chooses their order).
    expect(pathReads.map((refs) => [...refs].sort())).toEqual([['refs/heads/feature', 'refs/heads/main']]);
    expect(upstreamReceived).toEqual([]);
  });

  test('paths that could not be read: a push of the default branch is refused with a reason that says so; a push of another branch is forwarded', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve(null);
    const refused = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain('could not check this push of main');
    expect(upstreamReceived).toEqual([]);

    const forwarded = await push('--force', 'origin', 'HEAD:refs/heads/feature');
    expect(forwarded.code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
  });

  test('a ref the check left undecided (no fresh proof of the default tip) is forwarded; the default branch is still refused for its own config change', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({ 'refs/heads/main': ['kortix.yaml'], 'refs/heads/feature': null });
    const refused = await push('--force', 'origin', 'HEAD:refs/heads/feature', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain('"kortix config push" (refused: kortix.yaml)');
    expect(refused.output).toContain('feature (not pushed: another ref of this push was refused)');
    expect(upstreamReceived).toEqual([]);

    serve({ 'refs/heads/main': ['notes.md'], 'refs/heads/feature': null });
    const forwarded = await push('--force', 'origin', 'HEAD:refs/heads/feature', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(forwarded.output).not.toContain('[remote rejected]');
    expect(forwarded.code).toBe(0);
    expect([...upstreamReceived].sort()).toEqual(['refs/heads/feature', 'refs/heads/main']);
  });

  test('forwards a push that only deletes a branch, without reading paths', async () => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    serve({});
    const { code } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).toBe(0);
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
  });

  test('git serves the workspace (flag off, or no volume head): a config push of any branch is forwarded with no path read', async () => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    servedRule = null;
    changedPaths = new Map([[own, ['kortix.yaml']]]);
    pathReads = [];
    const { code } = await push('--force', 'origin', `HEAD:${own}`);
    expect(code).toBe(0);
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual([own]);
  });
});

// A git client never names one ref twice in a push. A request that does is
// refused whole, on every workspace, before any other check: an upstream that
// applies the commands one by one would otherwise land both.
describe('a push that names one ref twice', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
    servedRule = null;
  });

  async function rawPush(lines: string[]): Promise<{ status: number; report: string }> {
    upstreamReceived = [];
    __resetGitProxyMemosForTests();
    const body = lines.map((l) => pkt(l)).join('') + '0000';
    const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
    const res = await fetch(`${proxyBase}/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: Buffer.concat([Buffer.from(body, 'latin1'), Buffer.from('PACK'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])]),
    });
    return { status: res.status, report: await res.text() };
  }

  test('is refused whole, nothing forwarded, on a workspace git serves', async () => {
    const one = '1'.repeat(40);
    const two = '2'.repeat(40);
    const { status, report } = await rawPush([`${REMOTE_SHA} ${one} refs/heads/main\0report-status\n`, `${one} ${two} refs/heads/main\n`]);
    expect(status).toBe(200);
    expect(report).toContain('ng refs/heads/main this push names refs/heads/main more than once; push each ref once');
    expect(upstreamReceived).toEqual([]);
  });
});

// The pack a checked push buffers (a push to the default branch, or any push
// to a workspace served from its config volume) counts against one budget of
// the process and a share per account (push-buffer-budget.ts). Past it a
// served push answers 503 with Retry-After; the manifest check alone forwards
// it unchecked. The pack read and the upload of what the gate holds each have
// a deadline (push-body.ts). The limits are set low per test.
describe('the pack buffer of a checked push', () => {
  const KiB = 1024;
  const MiB = 1024 * KiB;
  const ZERO_SHA = '0'.repeat(40);
  const NEW_SHA = 'a'.repeat(39) + '1';
  const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
  const held = () => budget?.pushBufferHeld() ?? null;
  const NONE_HELD = { total: 0, accounts: 0 };
  const realUpstreamUrl = () => `http://127.0.0.1:${upstreamServer.port}/upstream.git`;

  /** A receive-pack body that creates `ref`: the command, a flush, then a pack of `packBytes` bytes (PACK, version 2, no entry, distinct filler). */
  function body(ref: string, packBytes: number): Uint8Array {
    const commands = Buffer.from(pkt(`${ZERO_SHA} ${NEW_SHA} ${ref}\0report-status side-band-64k\n`) + '0000', 'latin1');
    const pack = Buffer.alloc(packBytes);
    pack.write('PACK', 0, 'latin1');
    pack.writeUInt32BE(2, 4);
    for (let i = 12; i < packBytes; i += 1) pack[i] = (i * 31 + (i >> 8)) & 0xff;
    return new Uint8Array(Buffer.concat([commands, pack]));
  }
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

  /** POST a whole body to the proxy, as git does. */
  async function post(bytes: Uint8Array): Promise<{ status: number; retryAfter: string | null; connection: string | null; text: string }> {
    __resetGitProxyMemosForTests();
    const res = await fetch(`${proxyBase}/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after'), connection: res.headers.get('connection'), text: await res.text() };
  }

  /**
   * A push over a raw socket, chunked: `sent` as one chunk, the end of the
   * body only when `end`. The status and headers of the answer, or 'no answer'
   * after `waitMs`. `socket` lets a test cut the connection itself.
   */
  async function rawPush(sent: Uint8Array, opts: { end: boolean; waitMs: number }): Promise<{ answer: Promise<{ status: number | 'closed'; headers: Record<string, string> }>; socket: Socket }> {
    __resetGitProxyMemosForTests();
    const socket = connect(proxyServer.port!, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(
      `POST /${PROJECT_ID}.git/git-receive-pack HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Basic ${basic}\r\n` +
        'Content-Type: application/x-git-receive-pack-request\r\nTransfer-Encoding: chunked\r\n\r\n',
    );
    socket.write(`${sent.length.toString(16)}\r\n`);
    socket.write(sent);
    socket.write('\r\n');
    if (opts.end) socket.write('0\r\n\r\n');
    let received = '';
    const answer = new Promise<{ status: number | 'closed'; headers: Record<string, string> }>((resolve) => {
      socket.on('data', (data: Buffer) => {
        received += data.toString('latin1');
        const end = received.indexOf('\r\n\r\n');
        if (end < 0) return;
        const [statusLine, ...lines] = received.slice(0, end).split('\r\n');
        const headers = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
        resolve({ status: Number(statusLine!.split(' ')[1]), headers });
      });
      socket.on('close', () => resolve({ status: 'closed', headers: {} }));
      socket.on('error', () => {});
    });
    return { answer, socket };
  }

  /** `work`, or `{ status: 'no answer' }` once `ms` passes. */
  async function within<T>(ms: number, work: Promise<T>): Promise<T | { status: 'no answer' }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<{ status: 'no answer' }>((resolve) => (timer = setTimeout(() => resolve({ status: 'no answer' }), ms)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** True once `done` holds, false after `ms`. */
  async function until(done: () => boolean, ms = 5_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (!done()) {
      if (Date.now() > end) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
  }

  /** Hold every path read until the returned function runs: the pushes wait in their check, their packs read. */
  function holdChecks(): () => void {
    let release = () => {};
    pathReadHold = new Promise<void>((resolve) => (release = resolve));
    return () => {
      pathReadHold = null;
      release();
    };
  }

  /** What one push of a 256 KiB pack holds in its check (the budget's count of it). */
  async function heldByOnePush(): Promise<number> {
    const release = holdChecks();
    const solo = post(body('refs/heads/solo', 256 * KiB));
    expect(await until(() => pathReads.length === 1)).toBe(true);
    const bytes = held()?.total ?? Number.NaN;
    release();
    expect((await solo).status).toBe(200);
    pathReads = [];
    return bytes;
  }

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });
  beforeEach(() => {
    servedRule = { projectId: PROJECT_ID, rules: { manifestPath: 'kortix.yaml' } };
    changedPaths = new Map();
    pathReads = [];
    pathReadUpdates = [];
    upstreamReceived = [];
    upstreamBodies = [];
    joinedBytes = [];
  });
  afterEach(() => {
    budget?.setPushBufferLimitsForTests(null);
    deadlines?.setPushBodyDeadlinesForTests(null);
    pathReadHold = null;
    onPathRead = null;
    onUpstreamBody = null;
    upstreamAnswerHold = null;
    accountId = 'acc-1';
    upstreamUrl = realUpstreamUrl();
    servedRule = null;
    changedPaths = new Map();
  });

  test('three checked pushes fill the budget: a fourth answers 503 with Retry-After 5 and is not forwarded; once all end, the budget holds 0 bytes', async () => {
    const perPush = await heldByOnePush();
    budget?.setPushBufferLimitsForTests({ process: Math.floor(perPush * 3.5), account: perPush * 10 });
    upstreamReceived = [];
    const release = holdChecks();
    try {
      const three = [0, 1, 2].map((i) => post(body(`refs/heads/budget-${i}`, 256 * KiB)));
      expect(await until(() => pathReads.length === 3)).toBe(true);
      const fourth = await within(3_000, post(body('refs/heads/budget-3', 256 * KiB)));
      expect(fourth).toMatchObject({ status: 503, retryAfter: '5', connection: 'close' });
      expect('text' in fourth ? fourth.text : '').toContain('push again in 5 s');
      expect(pathReads).toHaveLength(3);
      release();
      expect((await Promise.all(three)).map((r) => r.status)).toEqual([200, 200, 200]);
      expect([...upstreamReceived].sort()).toEqual(['refs/heads/budget-0', 'refs/heads/budget-1', 'refs/heads/budget-2']);
      expect(held()).toEqual(NONE_HELD);
    } finally {
      release();
    }
  }, 15_000);

  test("one account's pushes hold at most its share: its third push answers 503 while another account's push is checked", async () => {
    const perPush = await heldByOnePush();
    budget?.setPushBufferLimitsForTests({ process: perPush * 20, account: Math.floor(perPush * 2.5) });
    upstreamReceived = [];
    const release = holdChecks();
    try {
      const two = [0, 1].map((i) => post(body(`refs/heads/share-${i}`, 256 * KiB)));
      expect(await until(() => pathReads.length === 2)).toBe(true);
      const third = await within(3_000, post(body('refs/heads/share-2', 256 * KiB)));
      expect(third).toMatchObject({ status: 503, retryAfter: '5' });
      accountId = 'acc-2';
      const other = post(body('refs/heads/other-account', 256 * KiB));
      expect(await until(() => pathReads.length === 3)).toBe(true);
      release();
      expect((await Promise.all([...two, other])).map((r) => r.status)).toEqual([200, 200, 200]);
      expect([...upstreamReceived].sort()).toEqual(['refs/heads/other-account', 'refs/heads/share-0', 'refs/heads/share-1']);
      expect(held()).toEqual(NONE_HELD);
    } finally {
      release();
    }
  }, 15_000);

  test('a push that moves the default branch past the budget answers 503 with Retry-After 5 too, not forwarded', async () => {
    budget?.setPushBufferLimitsForTests({ process: 64 * KiB, account: 64 * KiB });
    const answer = await post(body('refs/heads/main', 256 * KiB));
    expect(answer).toMatchObject({ status: 503, retryAfter: '5', connection: 'close' });
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual([]);
    expect(held()).toEqual(NONE_HELD);
  });

  test('a pack that stops arriving is cut at the read deadline: 408 and the connection closes, nothing forwarded, the budget back to 0', async () => {
    deadlines?.setPushBodyDeadlinesForTests({ packReadMs: 100 });
    const { answer, socket } = await rawPush(body('refs/heads/stalled', 256 * KiB).subarray(0, 100 * KiB), { end: false, waitMs: 3_000 });
    try {
      expect(await within(3_000, answer)).toMatchObject({ status: 408, headers: { connection: 'close' } });
      expect(pathReads).toEqual([]);
      expect(upstreamReceived).toEqual([]);
      expect(held()).toEqual(NONE_HELD);
    } finally {
      socket.destroy();
    }
  });

  test('a command section that stops arriving is cut at its deadline: 408, nothing forwarded', async () => {
    deadlines?.setPushBodyDeadlinesForTests({ commandSectionMs: 100 });
    const { answer, socket } = await rawPush(body('refs/heads/stalled', 1 * KiB).subarray(0, 20), { end: false, waitMs: 3_000 });
    try {
      expect(await within(3_000, answer)).toMatchObject({ status: 408, headers: { connection: 'close' } });
      expect(upstreamReceived).toEqual([]);
      expect(held()).toEqual(NONE_HELD);
    } finally {
      socket.destroy();
    }
  });

  test('a client that drops the connection mid-pack: the budget is back to 0', async () => {
    const { socket } = await rawPush(body('refs/heads/dropped', 512 * KiB).subarray(0, 300 * KiB), { end: false, waitMs: 3_000 });
    expect(await until(() => (held()?.total ?? 0) > 0, 3_000)).toBe(true);
    socket.destroy();
    expect(await until(() => held()?.total === 0, 3_000)).toBe(true);
    expect(held()).toEqual(NONE_HELD);
  });

  test('an upstream that cannot be reached: 502, the budget back to 0', async () => {
    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = closed.port;
    closed.stop(true);
    upstreamUrl = `http://127.0.0.1:${port}/upstream.git`;
    const answer = await post(body('refs/heads/unreachable', 256 * KiB));
    expect(answer.status).toBe(502);
    expect(held()).toEqual(NONE_HELD);
  });

  test('an upstream that does not take the held bytes is cut at the upload deadline: 502, the budget back to 0', async () => {
    deadlines?.setPushBodyDeadlinesForTests({ uploadMs: 200 });
    // Accepts the connection, never reads: the upload stalls once the socket buffers fill.
    const sockets: Socket[] = [];
    const stuck = createServer((s) => {
      s.pause();
      sockets.push(s);
    });
    await new Promise<void>((resolve) => stuck.listen(0, '127.0.0.1', () => resolve()));
    upstreamUrl = `http://127.0.0.1:${(stuck.address() as AddressInfo).port}/upstream.git`;
    try {
      const answer = await within(8_000, post(body('refs/heads/slow-upstream', 24 * MiB)));
      expect(answer).toMatchObject({ status: 502 });
      expect(held()).toEqual(NONE_HELD);
    } finally {
      for (const s of sockets) s.destroy();
      stuck.close();
    }
  }, 15_000);

  test('an upstream that answers at once, then neither takes the held bytes nor ends its answer: 502 at the upload deadline, the budget back to 0', async () => {
    deadlines?.setPushBodyDeadlinesForTests({ uploadMs: 200 });
    const sockets: Socket[] = [];
    const early = createServer((s) => {
      sockets.push(s);
      s.once('data', () => {
        s.pause();
        s.write('HTTP/1.1 200 OK\r\nContent-Type: application/x-git-receive-pack-result\r\nTransfer-Encoding: chunked\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) => early.listen(0, '127.0.0.1', () => resolve()));
    upstreamUrl = `http://127.0.0.1:${(early.address() as AddressInfo).port}/upstream.git`;
    try {
      const answer = await within(8_000, post(body('refs/heads/early-upstream', 24 * MiB)));
      expect(answer).toMatchObject({ status: 502 });
      expect(held()).toEqual(NONE_HELD);
    } finally {
      for (const s of sockets) s.destroy();
      early.close();
    }
  }, 15_000);

  test('a command section past 1 MiB is refused: 400, nothing forwarded, nothing held', async () => {
    // Commands and no flush: the section never ends.
    const line = pkt(`${ZERO_SHA} ${NEW_SHA} refs/heads/${'x'.repeat(60)}\n`);
    const bytes = Buffer.from(line.repeat(Math.ceil((1.5 * MiB) / line.length)), 'latin1');
    const answer = await post(new Uint8Array(bytes));
    expect(answer).toMatchObject({ status: 400, text: 'receive-pack command section is implausibly large' });
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual([]);
    expect(held()).toEqual(NONE_HELD);
  });

  test('a checked push holds its pack once: the check gets the blocks it was read into (64 KiB, then as large as all before, up to 1 MiB), the upstream gets the same blocks, nothing joined, every byte once and in order', async () => {
    let seen: { sizes: number[]; length: number; held: number } | null = null;
    let checked: { chunks?: Uint8Array[] } | null = null;
    onPathRead = (pack) => {
      const p = pack as { chunks?: Uint8Array[]; length: number };
      checked = p;
      seen = { sizes: Array.isArray(p.chunks) ? p.chunks.map((c) => c.length) : [], length: p.length, held: held()?.total ?? -1 };
    };
    // The proxy's upload to the upstream, chunk by chunk: the largest chunk it hands over.
    let largestHanded = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (init?.body instanceof ReadableStream && String(input).endsWith('/upstream.git/git-receive-pack')) {
        const tap = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            largestHanded = Math.max(largestHanded, chunk.length);
            controller.enqueue(chunk);
          },
        });
        init = { ...init, body: init.body.pipeThrough(tap) };
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const packBytes = 2 * MiB + KiB;
      const bytes = body('refs/heads/one-copy', packBytes);
      const answer = await post(bytes);
      expect(answer.status).toBe(200);
      expect(seen).toMatchObject({ sizes: [64 * KiB, 64 * KiB, 128 * KiB, 256 * KiB, 512 * KiB, MiB, KiB], length: packBytes });
      // The budget counts what the push holds: the body, plus the block not filled (under 1 MiB).
      expect(seen!.held).toBeGreaterThanOrEqual(bytes.length);
      expect(seen!.held).toBeLessThan(bytes.length + MiB);
      expect(largestHanded).toBeGreaterThan(0);
      expect(largestHanded).toBeLessThanOrEqual(MiB);
      expect(Math.max(0, ...joinedBytes)).toBeLessThan(packBytes);
      expect(upstreamBodies.at(-1)).toEqual({ bytes: bytes.length, sha: sha256(bytes) });
      expect(held()).toEqual(NONE_HELD);
      // The push let its bytes go: the pack the check got holds no block (a check past its deadline reads nothing more).
      expect(checked!.chunks).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('the bytes the upstream took go back to the budget before it answers', async () => {
    let releaseAnswer = () => {};
    upstreamAnswerHold = new Promise<void>((resolve) => (releaseAnswer = resolve));
    let bodyRead = false;
    let heldWhileAnswerWaits: unknown = null;
    onUpstreamBody = () => {
      bodyRead = true;
      heldWhileAnswerWaits = held();
    };
    const pending = post(body('refs/heads/given-back', 2 * MiB));
    try {
      expect(await until(() => bodyRead)).toBe(true);
      expect(heldWhileAnswerWaits).toEqual(NONE_HELD);
    } finally {
      releaseAnswer();
    }
    expect((await pending).status).toBe(200);
    expect(held()).toEqual(NONE_HELD);
  });

  test('a push to a workspace git serves (the manifest check only) past the budget is forwarded unchecked, as a pack over 32 MiB is', async () => {
    servedRule = null;
    budget?.setPushBufferLimitsForTests({ process: 1024, account: 1024 });
    const bytes = body('refs/heads/main', 256 * KiB);
    const answer = await post(bytes);
    expect(answer.status).toBe(200);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
    expect(upstreamBodies.at(-1)).toEqual({ bytes: bytes.length, sha: sha256(bytes) });
    expect(held()).toEqual(NONE_HELD);
  });

  test('the manifest check alone: a pack slower than the read deadline is forwarded unchecked, every byte once and in order; the upload deadline covers only the bytes the gate held', async () => {
    servedRule = null;
    deadlines?.setPushBodyDeadlinesForTests({ packReadMs: 100, uploadMs: 300 });
    const bytes = body('refs/heads/main', 256 * KiB);
    const first = 100 * KiB;
    const posts = () => upstreamConnections.filter((c) => c.method === 'POST').length;
    const before = posts();
    const { answer, socket } = await rawPush(bytes.subarray(0, first), { end: false, waitMs: 3_000 });
    try {
      // Past the deadline the gate forwards what it holds and passes the rest through.
      expect(await until(() => posts() > before, 3_000)).toBe(true);
      // The rest comes after the upload deadline: the upstream took the held bytes already, so it does not apply.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const rest = bytes.subarray(first);
      socket.write(`${rest.length.toString(16)}\r\n`);
      socket.write(rest);
      socket.write('\r\n0\r\n\r\n');
      expect(await within(3_000, answer)).toMatchObject({ status: 200 });
      expect(upstreamBodies.at(-1)).toEqual({ bytes: bytes.length, sha: sha256(bytes) });
      expect(held()).toEqual(NONE_HELD);
    } finally {
      socket.destroy();
    }
  });
});

// A checked push (any push to a workspace served from its config volume, and
// a push of the default branch) is walked past its push-option section to its
// pack (push-body.ts). Each push-option header follows the command section's
// pkt-line rule. A section that does not is refused as a malformed command
// section is: 400, nothing checked or forwarded, nothing held.
describe('the push-option walk validates each pkt-line length', () => {
  const ZERO_SHA = '0'.repeat(40);
  const NEW_SHA = 'a'.repeat(39) + '1';
  const NONE_HELD = { total: 0, accounts: 0 };
  /** A pack header: signature, version 2, zero objects. */
  const PACK = 'PACK\x00\x00\x00\x02\x00\x00\x00\x00';
  const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
  /** The pack of each path read, as its bytes when the check ran: the push empties the list once it forwards. */
  let checkedPacks: string[] = [];

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });
  beforeEach(() => {
    servedRule = { projectId: PROJECT_ID, rules: { manifestPath: 'kortix.yaml' } };
    changedPaths = new Map();
    pathReads = [];
    upstreamReceived = [];
    lastUpstreamBody = '';
    checkedPacks = [];
    onPathRead = (pack) => {
      checkedPacks.push(Buffer.concat((pack as { chunks: Uint8Array[] }).chunks).toString('latin1'));
    };
  });
  afterEach(() => {
    onPathRead = null;
    servedRule = null;
    changedPaths = new Map();
  });

  /** POST a push of `ref` whose commands ask for push options, with `afterCommands` after its command section: git never sends a malformed one. */
  async function post(ref: string, afterCommands: string): Promise<{ status: number; text: string }> {
    __resetGitProxyMemosForTests();
    const commands = pkt(`${ZERO_SHA} ${NEW_SHA} ${ref}\0report-status side-band-64k push-options\n`) + '0000';
    const res = await fetch(`${proxyBase}/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: Buffer.from(commands + afterCommands, 'latin1'),
    });
    return { status: res.status, text: await res.text() };
  }

  for (const [rule, afterCommands] of [
    ['a push-option header that is not four hex digits', `04zz0000${PACK}`],
    ['a push-option length of 1 to 3', `00030000${PACK}`],
    ['a negative push-option length', `-0040000${PACK}`],
    ['an invalid push-option header after a valid one', `0004-0040000${PACK}`],
  ] as const) {
    test(`${rule}: 400, nothing checked or forwarded, nothing held`, async () => {
      expect(await post('refs/heads/feature', afterCommands)).toEqual({ status: 400, text: 'malformed pkt-line length' });
      expect(pathReads).toEqual([]);
      expect(upstreamReceived).toEqual([]);
      expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
    });
  }

  test('a body that ends inside the push-option section: 400, nothing checked or forwarded, nothing held', async () => {
    expect(await post('refs/heads/feature', pkt('ci.skip'))).toEqual({ status: 400, text: 'truncated push-option section' });
    expect(pathReads).toEqual([]);
    expect(upstreamReceived).toEqual([]);
    expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
  });

  test('the manifest check alone (a workspace git serves, a push of the default branch) refuses it the same way', async () => {
    servedRule = null;
    expect(await post('refs/heads/main', `0004-0040000${PACK}`)).toEqual({ status: 400, text: 'malformed pkt-line length' });
    expect(upstreamReceived).toEqual([]);
    expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
  });

  test('the push-option section has a size bound: past 1 MiB, 400, nothing checked or forwarded, nothing held', async () => {
    // A section one pkt-line past the bound, flush-pkt included.
    const section = '0004'.repeat((1024 * 1024) / 4) + '0000';
    for (const ref of ['refs/heads/feature', 'refs/heads/main']) {
      expect(await post(ref, section + PACK)).toEqual({ status: 400, text: 'push-option section is implausibly large' });
      expect(pathReads).toEqual([]);
      expect(upstreamReceived).toEqual([]);
      expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
    }
  });

  test('a valid push-option section: the check gets the pack after it, and the upstream gets every byte', async () => {
    const options = pkt('ci.skip') + pkt('merge_request.create') + '0000';
    expect((await post('refs/heads/feature', options + PACK)).status).toBe(200);
    expect(checkedPacks).toEqual([PACK]);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    expect(lastUpstreamBody.endsWith(options + PACK)).toBe(true);
    expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
  });

  test('a real `git push -o` reaches the upstream with its option, and the check gets the pack after the option section', async () => {
    const { code, output } = await push('-o', 'ci.skip', '--force', 'origin', 'HEAD:refs/heads/feature');
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    expect(lastUpstreamBody).toContain('ci.skip');
    expect(checkedPacks).toHaveLength(1);
    expect(checkedPacks[0]!.startsWith('PACK')).toBe(true);
    expect(lastUpstreamBody.endsWith(checkedPacks[0]!)).toBe(true);
    expect(budget?.pushBufferHeld()).toEqual(NONE_HELD);
  });
});

// The client decides how small the chunks of its body are, down to one byte.
// The gate parses each chunk once, so its work grows with the length of the
// command section, not with the number of chunks.
describe('a command section sent in small chunks', () => {
  /** The CPU the gate may spend on one such request. */
  const CPU_BUDGET_SECONDS = 1;

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });

  /** `size` bytes of valid ref commands with no flush-pkt. */
  function commandsWithoutFlush(size: number): Uint8Array {
    const line = pkt(`${REMOTE_SHA} ${'d'.repeat(40)} refs/heads/feature\n`);
    return Buffer.from(line.repeat(Math.ceil(size / line.length)), 'latin1').subarray(0, size);
  }

  function cpuSecondsSince(start: NodeJS.CpuUsage): number {
    const used = process.cpuUsage(start);
    return (used.user + used.system) / 1e6;
  }

  /** POST `body` to the gate in `chunk`-byte chunks: the answer, and the CPU seconds this process spent on it. */
  async function postInChunks(body: Uint8Array, chunk: number) {
    upstreamReceived = [];
    const cpu = process.cpuUsage();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Past the budget the gate has failed already: stop sending, do not wait it out.
        if (sent % (1024 * chunk) === 0 && cpuSecondsSince(cpu) > CPU_BUDGET_SECONDS) {
          return controller.error(new Error('the gate spent its CPU budget'));
        }
        if (sent >= body.length) return controller.close();
        controller.enqueue(body.subarray(sent, sent + chunk));
        sent += chunk;
      },
    });
    const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
    const res = await gitProxyApp.fetch(
      new Request(`http://gate.test/${PROJECT_ID}.git/git-receive-pack`, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-git-receive-pack-request' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    );
    return { status: res.status, text: await res.text(), cpuSeconds: cpuSecondsSince(cpu) };
  }

  for (const [label, size, chunk, answer] of [
    ['64 KiB in 1-byte chunks, then the end of the body', 64 * 1024, 1, 'truncated receive-pack request'],
    ['1 MiB in 4-byte chunks, past the bound', MAX_COMMAND_SECTION_BYTES + 1024, 4, 'receive-pack command section is implausibly large'],
  ] as const) {
    test(`${label}: 400 as for one chunk, within the CPU budget`, async () => {
      const body = commandsWithoutFlush(size);
      expect(await postInChunks(body, body.length)).toMatchObject({ status: 400, text: answer });
      const small = await postInChunks(body, chunk);
      expect(small.cpuSeconds).toBeLessThan(CPU_BUDGET_SECONDS);
      expect(small).toMatchObject({ status: 400, text: answer });
      expect(upstreamReceived).toEqual([]);
    });
  }
});
