/**
 * `kortix ship` / `kortix cr` CLI flows (spec §14 SHIP-1..9 + §11 CR-9).
 *
 * Driven through the hermetic CLI subprocess fixture (fixtures/cli.ts).
 *
 * Runnable-now (no live git backend needed):
 *   - SHIP-7  `ship -n/--dry-run`  → prints would-be calls, NO side effects;
 *             an 11 MiB file in Git → the `kortix validate` size warning.
 *             (Logged in; the managed first-ship dry-run resolves the account via
 *             GET /accounts/me then prints the plan and returns before any write.)
 *   - SHIP-8  guards: not a Kortix dir → error; not logged in → "run kortix login".
 *             (Both are checked before any API call → pure-local, exit 1.)
 *   - ship --help → exit 0 (pure local).
 *
 * Backend-gated (self-skip locally via `requires`, verify on dev-api which has a
 * managed-GitHub backend; CR-9 additionally needs a real session, so it
 * is gated on `funded`):
 *   - SHIP-1  first ship, no origin → managed: POST /projects/provision, set
 *             origin, commit, token-header push, write git config kortix.workspace.
 *   - SHIP-2  first ship, existing origin → BYO: POST /projects {repo_url,name};
 *             origin never modified.
 *   - SHIP-3  first ship --origin <git-url> → BYO explicit; rewrites origin.
 *   - SHIP-4  first ship --origin managed → force managed even if origin exists.
 *   - SHIP-5  multi-account + --account <id|slug> mismatch → error listing slugs.
 *             (This sub-assertion IS partly runnable: --account with a bogus slug
 *             errors after GET /accounts/me — but it needs ≥1 account, so it runs
 *             logged in. The interactive-pick path can't be driven headless.)
 *   - SHIP-6  subsequent ship (linked) → GET /projects/:id; managed →
 *             POST /projects/:id/git-token then commit + push.
 *   - SHIP-9  --no-commit with a dirty tree → error (reached after provision, so
 *             gated); clean tree + HEAD → skip commit, push only.
 *   - CR-9    CLI mirror: kortix cr ls|show|open|merge|close|reopen.
 *
 * Why gate rather than mock: ke2e is black-box against a LIVE API with real
 * services. The managed-git push + provision + CR lifecycle only exist on a
 * target with the git backend (and, for CR, sandbox/session) wired. Gated flows
 * are green-or-skipped locally and exercise the real path on dev-api.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { Client as PgClient } from 'pg';
import { serveFixtureRepoLocally } from '../fixtures/local-git';
import { dirname, join } from 'node:path';

import { flow } from '../core/flow';
import { isKe2eRetryableError } from '../core/client';
import { assert } from '../core/expect';
import { waitFor } from '../core/poll';
import { CliSandbox, throwIfCliInfraFailure, type CliResult } from '../fixtures/cli';
import { dbSsl } from "../fixtures/db-ssl";

/** The workspace a checkout is linked to: `git config kortix.workspace`, or '' when unlinked. */
function linkedWorkspace(cwd: string): string {
  return Bun.spawnSync(['git', '-C', cwd, 'config', '--local', '--get', 'kortix.workspace']).stdout.toString().trim();
}

function check(description: string, pass: boolean, expected: unknown, actual: unknown): void {
  assert({ kind: 'cli', description, expected, actual, pass });
}

function checkExit(
  description: string,
  result: CliResult,
  expected: number,
): void {
  // CR-9 failed here in run 32306385663 with `HTTP 503: Kortix is temporarily
  // unavailable` — an edge blip recorded as a CLI contract failure, unretried.
  if (expected === 0) throwIfCliInfraFailure(result, description);
  check(description, result.exitCode === expected, expected, {
    exitCode: result.exitCode,
    output: result.all.slice(0, 3_000),
  });
}

/** Init a Kortix project in the sandbox cwd (with git) so ship has something to push. */
async function initProject(sb: CliSandbox): Promise<void> {
  const projectName = 'ship-fixture';
  const r = await sb.run(['init', projectName, '-y']);
  if (r.exitCode !== 0) throw new Error(`init failed in ship fixture: ${r.all}`);
  sb.enter(projectName);
}

flow('SHIP-DEFAULT', {
  domain: 'cli',
  timeoutMs: 300_000,
  requires: ['database'],
  routes: ['POST /v1/accounts/tokens', 'GET /v1/me', 'GET /v1/workspaces/:projectId',
    'POST /v1/connectors/workspaces/:projectId/connectors/sync'],
}, async (ctx) => {
  const project = await ctx.fixtures.project({ managedGit: true });
  const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name('ship-default') });
  const sb = new CliSandbox('ship-default');
  const db = new PgClient({ connectionString: ctx.env.databaseUrl ?? undefined, ssl: dbSsl(ctx.env.databaseUrl) });
  let gitServer: Awaited<ReturnType<typeof serveFixtureRepoLocally>> = null;
  try {
    await db.connect();
    gitServer = await serveFixtureRepoLocally(ctx, db, project.id, 'SHIP-DEFAULT');
    await initProject(sb);
    const branch = Bun.spawnSync(['git', 'checkout', '-b', 'default-proof'], { cwd: sb.cwd });
    check('new local branch avoids overwriting seeded remote main', branch.exitCode === 0, 0, branch.exitCode);
    checkExit('login without linking', await sb.login(pat, { noProject: true, account: ctx.P.accountId }), 0);
    checkExit('save default project', await sb.run(['projects', 'use', project.id]), 0);
    check('folder remains unlinked', linkedWorkspace(sb.cwd) === '', true, linkedWorkspace(sb.cwd));
    await ctx.step('unlinked ship uses saved default and pushes twice without creating a project', async () => {
      for (const content of ['first ship', 'second ship']) {
        sb.writeFile('DEFAULT-PROOF.md', content);
        const result = await sb.run(['ship', '-y', '--no-env', '--no-connect'], { timeoutMs: 120_000 });
        checkExit(content, result, 0);
        check('reports selected project', result.stdout.includes(project.id), project.id, result.stdout);
      }
      const clone = await sb.run(['projects', 'clone', project.id, 'readback']);
      checkExit('clone pushed default project for read-back', clone, 0);
      const checkout = Bun.spawnSync(['git', 'checkout', 'default-proof'], { cwd: join(sb.cwd, 'readback') });
      check('checkout pushed branch', checkout.exitCode === 0, 0, checkout.exitCode);
      check('second push persisted', sb.readFile('readback/DEFAULT-PROOF.md') === 'second ship', 'second ship', sb.readFile('readback/DEFAULT-PROOF.md'));
    });
  } finally {
    const server = gitServer;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.end();
    sb.dispose();
  }
});

// ─────────── CLONE-1 — a session clone pushes as the session ────────────────

/** Run git in a checkout with the CLI sandbox's env, so the clone's credential helper runs as the CLI would.
 *  Async on purpose: the local fixture git server runs in this process, and a sync spawn would block it. */
async function gitIn(cwd: string, args: string[], env: Record<string, string>): Promise<{ exitCode: number; all: string }> {
  const proc = Bun.spawn(['git', ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { exitCode, all: `${stdout}\n${stderr}` };
}

flow('CLONE-1', {
  domain: 'cli',
  timeoutMs: 300_000,
  requires: ['database'],
  routes: ['POST /v1/accounts/tokens', 'GET /v1/me', 'GET /v1/workspaces/:projectId',
    'GET /v1/git/:project/info/refs', 'POST /v1/git/:project/git-upload-pack',
    'POST /v1/git/:project/git-receive-pack'],
}, async (ctx) => {
  const project = await ctx.fixtures.project({ managedGit: true });
  const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name('clone-session') });
  const sb = new CliSandbox('clone-session');
  const db = new PgClient({ connectionString: ctx.env.databaseUrl ?? undefined, ssl: dbSsl(ctx.env.databaseUrl) });
  let gitServer: Awaited<ReturnType<typeof serveFixtureRepoLocally>> = null;
  // A session sandbox: the CLI config names the host `cloud` with no stored login, and the
  // session's identity is the injected KORTIX_TOKEN on the session's API base.
  const sandboxEnv = { KORTIX_TOKEN: pat, KORTIX_API_URL: ctx.env.apiUrl };
  const cloudHost = { url: sb.baseEnv().KORTIX_DEFAULT_API_BASE, token: '', user_id: '', user_email: '', account_id: '', logged_in_at: new Date(0).toISOString() };
  try {
    await db.connect();
    gitServer = await serveFixtureRepoLocally(ctx, db, project.id, 'CLONE-1');
    mkdirSync(dirname(sb.configFile), { recursive: true });
    writeFileSync(sb.configFile, JSON.stringify({ active: 'cloud', hosts: { cloud: cloudHost } }));
    const repo = join(sb.cwd, 'repo');

    await ctx.step('in a session, workspaces clone links the signed-out host cloud and installs the Kortix Git helper', async () => {
      checkExit('clone exit 0', await sb.run(['workspaces', 'clone', project.id, 'repo'], { env: sandboxEnv }), 0);
      check('clone linked to the workspace', linkedWorkspace(repo) === project.id, project.id, linkedWorkspace(repo));
      const host = (await gitIn(repo, ['config', '--local', '--get', 'kortix.host'], sb.baseEnv())).all.trim();
      check('link names host cloud', host === 'cloud', 'cloud', host);
      const helpers = (await gitIn(repo, ['config', '--local', '--get-regexp', '^credential\\..*\\.helper$'], sb.baseEnv())).all;
      check('repo-local Kortix Git helper', helpers.includes('git-credential'), 'git-credential', helpers);
    });

    await ctx.step('in a session, git push through the clone helper succeeds as KORTIX_TOKEN; ls-remote reads the branch back', async () => {
      const env = { ...sb.baseEnv(), ...sandboxEnv };
      writeFileSync(join(repo, 'CLONE-PROOF.md'), 'pushed from a session clone\n');
      await gitIn(repo, ['add', 'CLONE-PROOF.md'], env);
      const commit = await gitIn(repo, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'clone proof'], env);
      check('local commit', commit.exitCode === 0, 0, commit.all);
      const push = await gitIn(repo, ['push', 'origin', 'HEAD:refs/heads/clone-1-session'], env);
      check('session push exit 0', push.exitCode === 0, 0, push.all.replaceAll(pat, '[redacted]'));
      check('no login prompt', !push.all.includes('needs login'), 'no "needs login"', push.all.replaceAll(pat, '[redacted]'));
      const refs = await gitIn(repo, ['ls-remote', '--heads', 'origin', 'clone-1-session'], env);
      check('pushed branch reads back', refs.all.includes('refs/heads/clone-1-session'), 'refs/heads/clone-1-session', refs.all);
    });

    await ctx.step('outside a session (no KORTIX_TOKEN), the same clone still asks for kortix login --host cloud; after login it pushes', async () => {
      const laptop = sb.baseEnv();
      const refused = await gitIn(repo, ['push', 'origin', 'HEAD:refs/heads/clone-1-laptop'], laptop);
      check('signed-out push refused', refused.exitCode !== 0, 'non-zero', refused.exitCode);
      check('names kortix login --host cloud', refused.all.includes('Kortix Git needs login. Run: kortix login --host cloud'),
        'Kortix Git needs login. Run: kortix login --host cloud', refused.all);
      checkExit('login', await sb.login(pat, { noProject: true, account: ctx.P.accountId }), 0);
      const pushed = await gitIn(repo, ['push', 'origin', 'HEAD:refs/heads/clone-1-laptop'], laptop);
      check('signed-in push exit 0', pushed.exitCode === 0, 0, pushed.all.replaceAll(pat, '[redacted]'));
      const refs = await gitIn(repo, ['ls-remote', '--heads', 'origin', 'clone-1-laptop'], laptop);
      check('laptop branch reads back', refs.all.includes('refs/heads/clone-1-laptop'), 'refs/heads/clone-1-laptop', refs.all);
    });
  } finally {
    const server = gitServer;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.end();
    sb.dispose();
  }
});

// ─────────────────────── SHIP-7 — dry-run (runnable now) ─────────────────────

flow('SHIP-7', { domain: 'cli', routes: ['GET /v1/me'] }, async (ctx) => {
  const pat = await ctx.fixtures.pat({
    name: ctx.fixtures.name('cli-ship7'),
  });
  const sb = new CliSandbox('ship7');
  ctx.track('cli-sandbox', sb.cwd);
  try {
    await initProject(sb);
    const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
    check('login exit 0', login.exitCode === 0, 0, login.exitCode);

    await ctx.step(
      'ship -n (managed first-ship) → prints plan, exit 0, NO side effects',
      async () => {
        const r = await sb.run(['ship', '-n', '-y']);
        checkExit('exit 0', r, 0);
        check('prints a [dry-run] plan', /\[dry-run\]/i.test(r.all), true, r.stdout.slice(0, 300));
        check(
          'plan mentions provision (managed path)',
          /provision/i.test(r.all),
          true,
          r.stdout.includes('provision'),
        );
        // No side effects: no workspace link written, no origin remote added.
        check('no git config kortix.workspace written', linkedWorkspace(sb.cwd) === '', true, linkedWorkspace(sb.cwd));
        const remote = Bun.spawnSync(['git', '-C', sb.cwd, 'remote']);
        check(
          'no git remote added',
          remote.stdout.toString().trim() === '',
          '',
          remote.stdout.toString().trim(),
        );
      },
    );

    await ctx.step(
      'ship -n with an 11 MiB file in Git → repository size warning naming it, exit 0',
      async () => {
        writeFileSync(join(sb.cwd, 'intro.mp4'), Buffer.alloc(11 * 1024 * 1024));
        const r = await sb.run(['ship', '-n', '-y']);
        checkExit('exit 0 (a warning never blocks)', r, 0);
        check(
          'warns about the large file',
          r.all.includes('large static files are in Git') && r.all.includes('intro.mp4 (11.0 MiB)'),
          true,
          r.all.slice(0, 1_500),
        );
        check('recommends object storage', r.all.includes('object storage'), true, r.all.slice(0, 1_500));
      },
    );
  } finally {
    sb.dispose();
  }
});

// ─────────────────────── SHIP-8 — guards (runnable now) ──────────────────────

flow('SHIP-8', { domain: 'cli', routes: [] }, async (ctx) => {
  await ctx.step('ship outside a Kortix dir → error, exit 1 (pure-local guard)', async () => {
    const sb = new CliSandbox('ship8-nonk');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      const r = await sb.run(['ship']);
      check('exit 1', r.exitCode === 1, 1, r.exitCode);
      check(
        'says not a Kortix workspace',
        /not a kortix workspace/i.test(r.all),
        true,
        r.stderr.slice(0, 200),
      );
    } finally {
      sb.dispose();
    }
  });

  await ctx.step(
    "ship in a Kortix dir but not logged in → 'run kortix login', exit 1",
    async () => {
      const sb = new CliSandbox('ship8-nologin');
      ctx.track('cli-sandbox', sb.cwd);
      try {
        const init = await sb.run(['init', 'ship-guard', '-y']);
        check('init exit 0', init.exitCode === 0, 0, init.exitCode);
        sb.enter('ship-guard');
        const r = await sb.run(['ship']);
        checkExit('exit 1', r, 1);
        check(
          'tells the user to log in',
          /not logged in|kortix login/i.test(r.all),
          true,
          r.stderr.slice(0, 200),
        );
      } finally {
        sb.dispose();
      }
    },
  );

  await ctx.step('ship --help → exit 0 (pure local)', async () => {
    const sb = new CliSandbox('ship8-help');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      const r = await sb.run(['ship', '--help']);
      check('exit 0', r.exitCode === 0, 0, r.exitCode);
      check('prints usage', /Usage: kortix ship/.test(r.stdout), true, r.stdout.slice(0, 80));
    } finally {
      sb.dispose();
    }
  });
});

// ─────────────── SHIP-1 — first ship, no origin → managed (gated) ────────────

flow(
  'SHIP-1',
  {
    domain: 'cli',
    tags: ['deployed'],
    requires: ['managedGitPush'],
    // Each `ship` is allotted its own 120s CLI budget below, and a real ship
    // provisions a GitHub repo, commits, and pushes through the git proxy to a
    // DEPLOYED target. Without a flow-level budget the runner default is 120s
    // (core/runner.ts), so SHIP-1 could never fit one ship plus init/login — a timeout is NOT
    // retryable, so it fails the gate outright rather than flaking.
    timeoutMs: 300_000,
    routes: [
      'GET /v1/me',
      'POST /v1/projects/provision',
      'POST /v1/workspaces/:projectId/git-token',
    ],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship1'),
    });
    const sb = new CliSandbox('ship1');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      await ctx.step(
        'ship -y (no origin) → managed provision, git config kortix.workspace + origin set',
        async () => {
          const r = await sb.run(['ship', '-y'], { timeoutMs: 120_000 });
          checkExit('exit 0', r, 0);
          // Since #12812 the workspace link lives in the checkout's git config, not .kortix/link.json.
          const projectId = linkedWorkspace(sb.cwd);
          check('wrote git config kortix.workspace', projectId.length > 0, true, projectId);
          if (projectId) ctx.track('project', projectId);
          const remote = Bun.spawnSync(['git', '-C', sb.cwd, 'remote', 'get-url', 'origin']);
          check(
            'origin remote set to managed repo',
            remote.stdout.toString().trim().length > 0,
            true,
            remote.stdout.toString().trim(),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── SHIP-2 — first ship, existing origin → BYO (gated) ──────────

flow(
  'SHIP-2',
  {
    domain: 'cli',
    routes: ['GET /v1/me'],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship2'),
    });
    const sb = new CliSandbox('ship2');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      // Pre-set a non-GitHub origin: ship must refuse it as a BYO origin.
      const byoUrl = 'https://git.example.test/ke2e/byo.git';
      Bun.spawnSync(['git', '-C', sb.cwd, 'remote', 'add', 'origin', byoUrl]);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      await ctx.step(
        'ship -y with a non-GitHub origin → BYO rejected (GitHub-only), origin untouched',
        async () => {
          // POST /projects accepts only a GitHub repo_url (normalizeRepoUrl), so
          // ship refuses a non-GitHub origin itself, before any project request:
          // exit 2, no link.json, and (critically) the existing origin is never
          // clobbered (the single-writable-origin invariant). A real BYO happy
          // path needs a live GitHub repo + App installation (env-specific).
          const r = await sb.run(['ship', '-y'], { timeoutMs: 120_000 });
          check('ship refused the non-GitHub origin (exit 2)', r.exitCode === 2, 2, r.exitCode);
          check(
            'the refusal names the GitHub-only rule',
            r.stderr.includes('Kortix links GitHub repositories only'),
            true,
            r.stderr.slice(0, 300),
          );
          check(
            'no workspace link written on failure',
            linkedWorkspace(sb.cwd) === '',
            true,
            linkedWorkspace(sb.cwd),
          );
          const remote = Bun.spawnSync(['git', '-C', sb.cwd, 'remote', 'get-url', 'origin']);
          check(
            'origin NEVER modified (still the BYO url)',
            remote.stdout.toString().trim() === byoUrl,
            byoUrl,
            remote.stdout.toString().trim(),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── SHIP-3 — first ship --origin <git-url> → BYO (gated) ────────

flow(
  'SHIP-3',
  {
    domain: 'cli',
    routes: ['GET /v1/me'],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship3'),
    });
    const sb = new CliSandbox('ship3');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      await ctx.step(
        'ship -y --origin <non-GitHub url> → BYO rejected (GitHub-only), no link',
        async () => {
          // `--origin <url>` forces the BYO path. Ship refuses a non-GitHub url
          // before any project request and before setOrigin, so it exits 2, no
          // link.json is written, and the origin is not rewritten. The happy
          // path (origin rewritten to an explicit url) needs a real GitHub repo + App.
          const explicit = 'https://git.example.test/ke2e/explicit.git';
          const r = await sb.run(['ship', '-y', '--origin', explicit], {
            timeoutMs: 120_000,
          });
          check('ship refused the non-GitHub origin (exit 2)', r.exitCode === 2, 2, r.exitCode);
          check(
            'the refusal suggests --origin managed',
            r.stderr.includes('--origin managed'),
            true,
            r.stderr.slice(0, 300),
          );
          check(
            'no workspace link written on failure',
            linkedWorkspace(sb.cwd) === '',
            true,
            linkedWorkspace(sb.cwd),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── SHIP-4 — first ship --origin managed → managed (gated) ──────

flow(
  'SHIP-4',
  {
    domain: 'cli',
    requires: ['managedGitPush'],
    // Each `ship` is allotted its own 120s CLI budget below, and a real ship
    // provisions a GitHub repo, commits, and pushes through the git proxy to a
    // DEPLOYED target. Without a flow-level budget the runner default is 120s
    // (core/runner.ts), so SHIP-4 could never fit one ship plus init/login — a timeout is NOT
    // retryable, so it fails the gate outright rather than flaking.
    timeoutMs: 300_000,
    routes: [
      'GET /v1/me',
      'POST /v1/projects/provision',
      'POST /v1/workspaces/:projectId/git-token',
    ],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship4'),
    });
    const sb = new CliSandbox('ship4');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      // Existing origin present — but --origin managed must override it.
      Bun.spawnSync([
        'git',
        '-C',
        sb.cwd,
        'remote',
        'add',
        'origin',
        'https://git.example.test/ke2e/ignored.git',
      ]);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      await ctx.step(
        'ship -y --origin managed → force managed provision even with origin',
        async () => {
          // The CLI flag for forced-managed is `--origin managed` (ship.ts:
          // forceManaged = flags.origin === 'managed').
          const r = await sb.run(['ship', '-y', '--origin', 'managed'], {
            timeoutMs: 120_000,
          });
          checkExit('exit 0', r, 0);
          const linked = linkedWorkspace(sb.cwd);
          check('git config kortix.workspace written (managed)', linked.length > 0, true, linked);
          if (linked) ctx.track('project', linked);
          const remote = Bun.spawnSync(['git', '-C', sb.cwd, 'remote', 'get-url', 'origin']);
          check(
            'origin rewritten to the managed repo (not the ignored url)',
            !/ignored\.git/.test(remote.stdout.toString()),
            true,
            remote.stdout.toString().trim(),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── SHIP-5 — account selection (--account mismatch) ─────────────

flow('SHIP-5', { domain: 'cli', routes: ['GET /v1/me'] }, async (ctx) => {
  const pat = await ctx.fixtures.pat({
    name: ctx.fixtures.name('cli-ship5'),
  });
  const sb = new CliSandbox('ship5');
  ctx.track('cli-sandbox', sb.cwd);
  try {
    await initProject(sb);
    const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
    check('login exit 0', login.exitCode === 0, 0, login.exitCode);

    await ctx.step(
      'ship --account <bogus slug> → error listing the real slugs, exit 1',
      async () => {
        // resolveShipAccount lists accounts via GET /accounts/me, then errors when
        // the requested account/slug isn't among them — listing the known slugs.
        const r = await sb.run(['ship', '-y', '--account', 'ke2e-no-such-account-xyz'], {
          timeoutMs: 60_000,
        });
        checkExit('exit 1', r, 1);
        check(
          'error names the missing account',
          /no account "ke2e-no-such-account-xyz"/i.test(r.all),
          true,
          r.all.slice(0, 1_000),
        );
        check(
          'no project created (no workspace link)',
          linkedWorkspace(sb.cwd) === '',
          true,
          linkedWorkspace(sb.cwd),
        );
      },
    );
  } finally {
    sb.dispose();
  }
});

// ─────────────── SHIP-6 — subsequent ship (linked, managed) (gated) ──────────

flow(
  'SHIP-6',
  {
    domain: 'cli',
    requires: ['managedGitPush'],
    // Each `ship` is allotted its own 120s CLI budget below, and a real ship
    // provisions a GitHub repo, commits, and pushes through the git proxy to a
    // DEPLOYED target. Without a flow-level budget the runner default is 120s
    // (core/runner.ts), so SHIP-6 could never fit its two ships — a timeout is NOT
    // retryable, so it fails the gate outright rather than flaking.
    timeoutMs: 600_000,
    routes: [
      'GET /v1/me',
      'POST /v1/projects/provision',
      'GET /v1/workspaces/:projectId',
      'POST /v1/workspaces/:projectId/git-token',
    ],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship6'),
    });
    const sb = new CliSandbox('ship6');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      // First ship (managed) to establish the link.
      const first = await sb.run(['ship', '-y'], { timeoutMs: 120_000 });
      checkExit('first ship exit 0', first, 0);
      const linked = linkedWorkspace(sb.cwd);
      check('git config kortix.workspace written', linked.length > 0, true, linked);
      if (linked) ctx.track('project', linked);

      await ctx.step(
        'second ship (linked, managed) → GET /projects/:id + fresh git-token + push',
        async () => {
          // Make a change so there's something to commit + push.
          sb.writeFile('CHANGELOG.md', `ke2e ship-6 ${Date.now()}\n`);
          const r = await sb.run(['ship', '-y', '-m', 'ke2e: ship-6 sync'], {
            timeoutMs: 120_000,
          });
          checkExit('exit 0', r, 0);
          check(
            'reports a sync (not a new project)',
            /sync|shipped/i.test(r.all),
            true,
            r.stdout.slice(0, 300),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── SHIP-9 — --no-commit semantics (gated) ──────────────────────

flow(
  'SHIP-9',
  {
    domain: 'cli',
    requires: ['managedGitPush'],
    // Each `ship` is allotted its own 120s CLI budget below, and a real ship
    // provisions a GitHub repo, commits, and pushes through the git proxy to a
    // DEPLOYED target. Without a flow-level budget the runner default is 120s
    // (core/runner.ts), so SHIP-9 could never fit its three ships — a timeout is NOT
    // retryable, so it fails the gate outright rather than flaking.
    timeoutMs: 900_000,
    routes: [
      'GET /v1/me',
      'POST /v1/projects/provision',
      'GET /v1/workspaces/:projectId',
      'POST /v1/workspaces/:projectId/git-token',
    ],
  },
  async (ctx) => {
    const pat = await ctx.fixtures.pat({
      name: ctx.fixtures.name('cli-ship9'),
    });
    const sb = new CliSandbox('ship9');
    ctx.track('cli-sandbox', sb.cwd);
    try {
      await initProject(sb);
      const login = await sb.login(pat, { noProject: true, account: ctx.P.accountId });
      check('login exit 0', login.exitCode === 0, 0, login.exitCode);

      // Establish the link via a first managed ship (clean push of the scaffold).
      const first = await sb.run(['ship', '-y'], { timeoutMs: 120_000 });
      checkExit('first ship exit 0', first, 0);
      const linked = linkedWorkspace(sb.cwd);
      if (linked) ctx.track('project', linked);

      await ctx.step('--no-commit with a dirty tree → error (exit 1)', async () => {
        sb.writeFile('DIRTY.md', `uncommitted ${Date.now()}\n`);
        const r = await sb.run(['ship', '-y', '--no-commit'], {
          timeoutMs: 120_000,
        });
        check('exit 1', r.exitCode === 1, 1, r.exitCode);
        check(
          'explains dirty + --no-commit',
          /dirty|no-commit/i.test(r.all),
          true,
          r.stderr.slice(0, 240),
        );
      });

      await ctx.step(
        '--no-commit with a clean tree → skip commit, push only (exit 0)',
        async () => {
          // Commit the dirty file so the tree is clean, then ship --no-commit.
          Bun.spawnSync(['git', '-C', sb.cwd, 'add', '-A']);
          Bun.spawnSync(['git', '-C', sb.cwd, 'commit', '-m', 'ke2e: clean for ship-9'], {
            env: { ...process.env, ...sb.baseEnv() } as any,
          });
          const r = await sb.run(['ship', '-y', '--no-commit'], {
            timeoutMs: 120_000,
          });
          check('exit 0', r.exitCode === 0, 0, r.exitCode);
          check(
            'clean tree path or push reported',
            /clean working tree|pushed|shipped/i.test(r.all),
            true,
            r.stdout.slice(0, 300),
          );
        },
      );
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── CR-9 — CLI change-request mirror (gated on a session) ───────

flow(
  'CR-9',
  {
    domain: 'cli',
    requires: ['funded', 'sandbox'],
    serial: true,
    timeoutMs: 1_200_000,
    routes: [
      'GET /v1/me',
      'POST /v1/projects/provision',
      'POST /v1/workspaces/:projectId/sessions',
      'POST /v1/workspaces/:projectId/sessions/:sessionId/start',
      'POST /v1/workspaces/:projectId/sessions/:sessionId/commit-push',
      'POST /v1/workspaces/:projectId/change-requests',
      'GET /v1/workspaces/:projectId/change-requests',
      'GET /v1/workspaces/:projectId/change-requests/:crId',
      'GET /v1/workspaces/:projectId/change-requests/:crId/merge-preview',
      'POST /v1/workspaces/:projectId/change-requests/:crId/merge',
      'POST /v1/workspaces/:projectId/change-requests/:crId/close',
      'POST /v1/workspaces/:projectId/change-requests/:crId/reopen',
    ],
  },
  async (ctx) => {
    // A CR needs a real project with a pushed base + a head branch (a session
    // branch). We provision the project via the API fixture (managed git), then
    // drive the CLI cr subcommands against it with KORTIX_PROJECT_ID + a
    // project-scoped token in the env (the in-sandbox contract the CLI reads).
    const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-cr9') });
    const project = await ctx.fixtures.project({
      name: ctx.fixtures.name('cli-cr9-proj'),
      seed: true,
    });
    // A session creates the head branch the CR will propose.
    const session = await ctx.fixtures.session(project, {
      prompt: 'ke2e cr-9 head branch',
    });

    const started = await waitFor(
      async () => {
        const r = await ctx.client.as(ctx.P.OWNER).post(
          '/v1/workspaces/:projectId/sessions/:sessionId/start',
          {},
          {
            params: { projectId: project.id, sessionId: session.id },
            query: { wait_ms: '8000' },
            timeoutMs: 25_000,
          },
        );
        if (r.statusCode >= 500 && r.statusCode <= 599) return null;
        r.status(200);
        return r.json<any>();
      },
      {
        until: (body) =>
          body?.stage === 'ready' &&
          Boolean(body?.sandbox?.external_id ?? body?.sandbox?.externalId),
        timeoutMs: 660_000,
        intervalMs: 3_000,
        description: `CR-9 session runtime ready for ${session.id}`,
        retryOnError: isKe2eRetryableError,
      },
    );
    const sandboxId = String(started.sandbox.external_id ?? started.sandbox.externalId);
    const fileName = `ke2e-cr-${Date.now()}.md`;
    const form = new FormData();
    form.append('path', '.');
    form.append(
      'file',
      new File(['# CLI change request fixture\n'], fileName, {
        type: 'text/markdown',
      }),
    );
    const uploaded = await ctx.client
      .as(ctx.P.OWNER)
      .request('POST', `/v1/p/${encodeURIComponent(sandboxId)}/8000/file/upload`, {
        body: form,
      });
    uploaded.status(200);
    const committed = await ctx.client
      .as(ctx.P.OWNER)
      .post(
        '/v1/workspaces/:projectId/sessions/:sessionId/commit-push',
        { message: 'Add change request fixture' },
        { params: { projectId: project.id, sessionId: session.id } },
      );
    committed.status(200).body().has('$.committed', true).has('$.pushed', true);

    const sb = new CliSandbox('cr9');
    ctx.track('cli-sandbox', sb.cwd);
    // The CLI resolves project + auth from the env inside a sandbox:
    //   KORTIX_TOKEN (project-scoped PAT) + KORTIX_PROJECT_ID.
    const crEnv = {
      KORTIX_TOKEN: pat,
      KORTIX_PROJECT_ID: project.id,
      KORTIX_API_URL: ctx.env.apiUrl,
    };
    try {
      await ctx.step('cr ls (empty) → exit 0', async () => {
        const r = await sb.run(['cr', 'ls'], { env: crEnv });
        checkExit('exit 0', r, 0);
      });

      let crNumber = '';
      await ctx.step('cr open --head <session> --title → creates a CR', async () => {
        const r = await sb.run(['cr', 'open', '--head', session.id, '--title', 'ke2e cli CR'], {
          env: crEnv,
        });
        checkExit('exit 0', r, 0);
        check('reports the opened CR number', /CR #\d+/.test(r.all), true, r.stdout.slice(0, 200));
        const m = r.stdout.match(/CR #(\d+)/);
        crNumber = m ? m[1] : '';
      });

      await ctx.step('cr show <n> + cr ls → the CR is listed', async () => {
        const ls = await sb.run(['cr', 'ls', '--status', 'all'], {
          env: crEnv,
        });
        check('ls exit 0', ls.exitCode === 0, 0, ls.exitCode);
        if (crNumber) {
          const show = await sb.run(['cr', 'show', crNumber], { env: crEnv });
          check('show exit 0', show.exitCode === 0, 0, show.exitCode);
        }
      });

      await ctx.step('cr close <n> then cr reopen <n> → lifecycle toggles', async () => {
        if (!crNumber) {
          check('CR number captured', false, '<number>', crNumber);
          return;
        }
        const close = await sb.run(['cr', 'close', crNumber], { env: crEnv });
        check('close exit 0', close.exitCode === 0, 0, close.exitCode);
        const reopen = await sb.run(['cr', 'reopen', crNumber], {
          env: crEnv,
        });
        check('reopen exit 0', reopen.exitCode === 0, 0, reopen.exitCode);
      });

      await ctx.step('cr merge <n> → merged', async () => {
        if (!crNumber) {
          check('CR number captured', false, '<number>', crNumber);
          return;
        }
        const merge = await sb.run(['cr', 'merge', crNumber], { env: crEnv });
        checkExit('merge exit 0', merge, 0);
      });
    } finally {
      sb.dispose();
    }
  },
);

// ─────────────── CR-22 — kortix cr revert (Config Volume P1.7) ──────────────

/** Strip terminal colors so a line compares as text. */
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

flow(
  'CR-22',
  {
    domain: 'cli',
    requires: ['database'],
    timeoutMs: 600_000,
    routes: [
      'GET /v1/workspaces/:projectId/change-requests',
      'GET /v1/workspaces/:projectId/change-requests/:crId',
      'POST /v1/workspaces/:projectId/change-requests',
      'POST /v1/workspaces/:projectId/change-requests/:crId/merge',
      'POST /v1/workspaces/:projectId/change-requests/:crId/revert',
    ],
  },
  async (ctx) => {
    if (ctx.env.target !== 'local') return; // the commits are pushed straight to the bare repository
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const project = await ctx.fixtures.project({ managedGit: true });
    const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-cr22') });
    const owner = ctx.client.as(ctx.P.OWNER);
    const sb = new CliSandbox('cr22');
    const db = new PgClient({ connectionString: ctx.env.databaseUrl ?? undefined, ssl: dbSsl(ctx.env.databaseUrl) });
    const work = mkdtempSync(join(tmpdir(), 'ke2e-cr22-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: work, stdio: 'pipe' }).toString().trim();
    const commit = (files: Record<string, string>, message: string) => {
      for (const [file, content] of Object.entries(files)) writeFileSync(join(work, file), content);
      git('add', '-A');
      git('-c', 'user.name=KE2E', '-c', 'user.email=ke2e@example.test', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    let base = 'main';
    const mainTip = () => {
      git('fetch', '-q', 'origin', base);
      return git('rev-parse', `origin/${base}`);
    };
    const onMain = (file: string): string | null => {
      git('fetch', '-q', 'origin', base);
      try {
        return execFileSync('git', ['show', `origin/${base}:${file}`], { cwd: work, stdio: 'pipe' }).toString();
      } catch {
        return null;
      }
    };
    const fromMain = (branch: string) => {
      git('fetch', '-q', 'origin', base);
      git('checkout', '-q', '-B', branch, `origin/${base}`);
    };
    const cr = (...args: string[]) => sb.run(['cr', ...args, '--workspace', project.id]);
    /** Push a branch with `files`, open it with the CLI and merge it with the CLI. Returns the request number. */
    const pushOpenMerge = async (branch: string, files: Record<string, string>): Promise<string> => {
      fromMain(branch);
      commit(files, `ke2e ${branch}`);
      git('push', '-q', 'origin', branch);
      const opened = await cr('open', '--head', branch, '--title', `ke2e ${branch}`);
      checkExit(`open ${branch} exit 0`, opened, 0);
      const number = plain(opened.stdout).match(/CR #(\d+)/)?.[1];
      if (!number) throw new Error(`open printed no CR number: ${opened.all.slice(0, 500)}`);
      const merged = await cr('merge', number);
      checkExit(`merge #${number} exit 0`, merged, 0);
      check(`merge #${number} prints Merged`, plain(merged.stdout).includes(`Merged CR #${number}`), `Merged CR #${number}`, merged.stdout.slice(0, 300));
      return number;
    };
    const revertRecord = async (number: string) => {
      const list = await owner.get('/v1/workspaces/:projectId/change-requests', { params: { projectId: project.id }, query: { status: 'all' } });
      const row = list.json<{ change_requests: Array<{ cr_id: string; number: number; revert?: { commit_sha: string } }> }>().change_requests.find((c) => String(c.number) === number);
      if (!row) throw new Error(`the API lists no change request #${number}`);
      const read = await owner.get('/v1/workspaces/:projectId/change-requests/:crId', { params: { projectId: project.id, crId: row.cr_id } });
      read.status(200);
      return read.json<{ change_request: { status: string; revert?: { commit_sha: string; reverted_by: string } } }>().change_request;
    };
    try {
      await db.connect();
      checkExit('login', await sb.login(pat, { noProject: true, account: ctx.P.accountId }), 0);
      let seedReadme = '';
      await ctx.step('clone the workspace repository and read README.md on main', async () => {
        const { rows } = await db.query('SELECT repo_url, default_branch FROM kortix.projects WHERE project_id = $1', [project.id]);
        base = String(rows[0]?.default_branch || 'main');
        git('clone', '-q', '--branch', base, String(rows[0]?.repo_url), '.');
        seedReadme = onMain('README.md') ?? '';
        if (!seedReadme) throw new Error('main has no README.md to change');
      });

      let docs = '';
      await ctx.step('kortix cr open and cr merge land a branch that edits README.md and adds notes.md → exit 0; main has both changes', async () => {
        docs = await pushOpenMerge('ke2e-cr22-docs', { 'README.md': `${seedReadme}\nA line the revert takes back.\n`, 'notes.md': 'notes\n' });
        if (onMain('notes.md') !== 'notes\n') throw new Error('main lacks notes.md after the merge');
      });

      let laterSha = '';
      await ctx.step('a later, unrelated commit lands on main (later.txt)', async () => {
        fromMain(base);
        laterSha = commit({ 'later.txt': 'later\n' }, 'later: unrelated');
        git('push', '-q', 'origin', base);
        if (mainTip() !== laterSha) throw new Error('main is not at the later commit');
      });

      let revertSha = '';
      await ctx.step('kortix cr revert <n> → exit 0 and one line naming the request, the commit and main; main is one new commit on the later commit, README.md as before, notes.md gone, later.txt stays', async () => {
        const r = await cr('revert', docs);
        checkExit('revert exit 0', r, 0);
        const record = await revertRecord(docs);
        revertSha = record.revert?.commit_sha ?? '';
        check('the API records the revert', record.status === 'merged' && revertSha !== '', 'merged + revert.commit_sha', record);
        const line = plain(r.stdout).split('\n').map((l) => l.trim()).filter(Boolean);
        check('stdout is exactly the revert line', JSON.stringify(line) === JSON.stringify([`✓ Reverted CR #${docs} on ${base} with commit ${revertSha.slice(0, 7)}.`]), [`✓ Reverted CR #${docs} on ${base} with commit ${revertSha.slice(0, 7)}.`], line);
        check('main is at the revert commit', mainTip() === revertSha, revertSha, mainTip());
        check('the revert commit sits on the later commit', git('rev-parse', `${revertSha}^@`) === laterSha, laterSha, git('rev-parse', `${revertSha}^@`));
        check('README.md is as before the merge', onMain('README.md') === seedReadme, 'seed README.md', onMain('README.md'));
        check('notes.md is gone', onMain('notes.md') === null, null, onMain('notes.md'));
        check('later.txt stays', onMain('later.txt') === 'later\n', 'later\n', onMain('later.txt'));
      });

      await ctx.step('a second kortix cr revert <n> → exit 1, code CR_ALREADY_REVERTED on stderr, stdout empty; main unchanged', async () => {
        const r = await cr('revert', docs);
        check('exit 1', r.exitCode === 1, 1, { exitCode: r.exitCode, output: r.all.slice(0, 1_000) });
        check('stderr names the code', plain(r.stderr).includes('code: CR_ALREADY_REVERTED'), 'code: CR_ALREADY_REVERTED', r.stderr.slice(0, 1_000));
        check('stdout empty', r.stdout.trim() === '', '', r.stdout);
        check('main unchanged', mainTip() === revertSha, revertSha, mainTip());
      });

      await ctx.step('cr ls --status all and cr show label the request reverted with its short commit', async () => {
        const ls = await cr('ls', '--status', 'all');
        checkExit('ls exit 0', ls, 0);
        const row = plain(ls.stdout).split('\n').find((l) => l.includes(`#${docs} `)) ?? '';
        check('ls row says reverted by <commit>', row.includes('↩ reverted') && row.includes(`reverted by ${revertSha.slice(0, 7)}`), `↩ reverted … reverted by ${revertSha.slice(0, 7)}`, row);
        const show = await cr('show', docs);
        checkExit('show exit 0', show, 0);
        const text = plain(show.stdout);
        check('show says reverted by <commit>', text.includes('↩ reverted') && text.includes(`Merged into ${base}, then reverted by commit ${revertSha.slice(0, 7)}.`), 'reverted line', text.slice(0, 600));
      });

      await ctx.step('a merged request adds conflict.txt and a later commit edits it: cr revert → exit 1, code CR_REVERT_CONFLICT, conflict.txt listed; main unchanged', async () => {
        const conflict = await pushOpenMerge('ke2e-cr22-conflict', { 'conflict.txt': 'first\n' });
        fromMain(base);
        const edited = commit({ 'conflict.txt': 'first\nsecond\n' }, 'edit conflict.txt');
        git('push', '-q', 'origin', base);
        const r = await cr('revert', conflict);
        check('exit 1', r.exitCode === 1, 1, { exitCode: r.exitCode, output: r.all.slice(0, 1_000) });
        check('stderr names the code', plain(r.stderr).includes('code: CR_REVERT_CONFLICT'), 'code: CR_REVERT_CONFLICT', r.stderr.slice(0, 1_000));
        check('stderr lists conflict.txt', /^\s+conflict\.txt$/m.test(plain(r.stderr)), 'conflict.txt line', r.stderr.slice(0, 1_000));
        check('main unchanged', mainTip() === edited, edited, mainTip());
        check('the request has no revert record', (await revertRecord(conflict)).revert === undefined, undefined, 'revert record');
      });

      await ctx.step('cr revert <n> --json → exit 0 and the response body: revert.commit_sha is main\'s tip', async () => {
        const extra = await pushOpenMerge('ke2e-cr22-extra', { 'extra.txt': 'extra\n' });
        const r = await cr('revert', extra, '--json');
        checkExit('exit 0', r, 0);
        const body = JSON.parse(plain(r.stdout)) as { change_request: { status: string }; revert: { commit_sha: string; base_sha_after: string } };
        check('status stays merged', body.change_request.status === 'merged', 'merged', body.change_request.status);
        check('revert.commit_sha is main\'s tip', body.revert.commit_sha === mainTip() && body.revert.base_sha_after === mainTip(), mainTip(), body.revert);
        check('extra.txt is gone', onMain('extra.txt') === null, null, onMain('extra.txt'));
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
      await db.end();
      sb.dispose();
    }
  },
);
