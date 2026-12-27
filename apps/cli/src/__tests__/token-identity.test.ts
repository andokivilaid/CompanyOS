import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cachedTokenIdentity,
  clearTokenIdentityCache,
  formatGrantList,
  identityFromMe,
  rememberTokenIdentity,
  tokenKindLabel,
} from '../api/token-identity.ts';
import {
  denialDetailFromBody,
  grantHolds,
  printPermissionDenialIdentity,
  recordPermissionDenial,
  resetPermissionDenial,
  withIssues,
} from '../token-denial.ts';
import type { MeResponse } from '../api/types.ts';

const ENV_KEYS = [
  'KORTIX_TOKEN',
  'KORTIX_TOKEN',
  'KORTIX_API_URL',
  'KORTIX_PROJECT_ID',
  'KORTIX_SESSION_ID',
  'BASH_ENV',
  'KORTIX_DISABLE_SANDBOX_ENV_FILE',
  'KORTIX_CONFIG_FILE',
  'KORTIX_AUTH_FILE',
] as const;

let saved: Record<string, string | undefined>;
let dir: string;

/** An `/accounts/me` body for a person's workspace-bound PAT (no agent, no
 *  session): the shape the API returns for a key minted in the web at
 *  /settings/tokens. The account row names the workspace the key is bound to
 *  (`workspace_id` = `token_context.project_id`). */
function personMe(): MeResponse {
  return {
    user_id: 'user_123',
    email: 'person@example.com',
    token_context: {
      auth_type: 'pat',
      project_id: '5a1e0c0a-0000-4000-8000-00000000000a',
      session_id: null,
      agent: null,
      connectors: null,
      kortix_permissions: null,
      kortix_cli: null,
    },
    accounts: [
      {
        account_id: 'acc_123',
        workspace_id: '5a1e0c0a-0000-4000-8000-00000000000a',
        slug: 'acc123',
        name: 'Setup Workspace',
        role: 'owner',
      },
    ],
  };
}

/** An `/accounts/me` body for a minted agent session token — the exact shape
 *  the API returns for the SampleCo `osp-vision-route-agent` case. */
function agentMe(): MeResponse {
  return {
    user_id: 'user_123',
    email: 'owner@example.com',
    token_context: {
      auth_type: 'pat',
      project_id: '5a1e0c0a-0000-4000-8000-00000000000a',
      session_id: '5a1e0c0b-0000-4000-8000-00000000000b',
      agent: 'osp-vision-route-agent',
      connectors: [],
      kortix_permissions: ['project.secret.read', 'project.secret.write'],
      kortix_cli: ['project.secret.read', 'project.secret.write'],
    },
    accounts: [],
  };
}

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.KORTIX_DISABLE_SANDBOX_ENV_FILE = '1';
  dir = mkdtempSync(join(tmpdir(), 'kortix-token-identity-'));
  process.env.KORTIX_CONFIG_FILE = join(dir, 'config.json');
  clearTokenIdentityCache();
  resetPermissionDenial();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  clearTokenIdentityCache();
  resetPermissionDenial();
});

describe('token identity cache', () => {
  test('remembers what a token resolves to and reads it back', () => {
    rememberTokenIdentity('kortix_pat_session', agentMe());
    clearTokenIdentityCache(); // force a disk read, not the in-process memo

    const identity = cachedTokenIdentity('kortix_pat_session');
    expect(identity?.agent).toBe('osp-vision-route-agent');
    expect(identity?.sessionId).toBe('5a1e0c0b-0000-4000-8000-00000000000b');
    expect(identity?.permissions).toEqual(['project.secret.read', 'project.secret.write']);
  });

  test('reads the grant from a pre-rename API that only sends kortix_cli', () => {
    const me = agentMe();
    delete (me.token_context as { kortix_permissions?: unknown }).kortix_permissions;
    expect(identityFromMe(me).permissions).toEqual(['project.secret.read', 'project.secret.write']);
  });

  test('reads a cache entry written before the rename (kortixCli key)', () => {
    writeFileSync(
      join(dir, 'token-identity.json'),
      JSON.stringify({
        entries: {
          [createHash('sha256').update('kortix_pat_legacy').digest('hex').slice(0, 16)]: {
            fetchedAt: Date.now(),
            identity: {
              authType: 'pat',
              agent: 'a',
              projectId: 'p',
              sessionId: 's',
              kortixCli: 'all',
              userId: 'u',
              userEmail: 'e',
            },
          },
        },
      }),
    );
    clearTokenIdentityCache();
    const identity = cachedTokenIdentity('kortix_pat_legacy');
    expect(identity?.permissions).toBe('all');
    expect(identity).not.toHaveProperty('kortixCli');
  });

  test('never writes the token itself to disk, and keeps the file 0600', () => {
    rememberTokenIdentity('kortix_pat_supersecret', agentMe());
    const path = join(dir, 'token-identity.json');
    const raw = readFileSync(path, 'utf8');

    expect(raw).not.toContain('kortix_pat_supersecret');
    expect(raw).toContain('osp-vision-route-agent');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('a re-minted token misses the cache instead of showing a stale agent', () => {
    rememberTokenIdentity('kortix_pat_old', agentMe());
    clearTokenIdentityCache();

    expect(cachedTokenIdentity('kortix_pat_old')?.agent).toBe('osp-vision-route-agent');
    expect(cachedTokenIdentity('kortix_pat_new')).toBeNull();
  });

  test('an expired entry is a miss, but the error path can still read it', () => {
    rememberTokenIdentity('kortix_pat_session', agentMe());
    const path = join(dir, 'token-identity.json');
    const file = JSON.parse(readFileSync(path, 'utf8')) as {
      entries: Record<string, { fetchedAt: number }>;
    };
    for (const entry of Object.values(file.entries)) {
      entry.fetchedAt = Date.now() - 60 * 60 * 1000; // 1h — past the 15m TTL
    }
    writeFileSync(path, JSON.stringify(file));
    clearTokenIdentityCache();

    expect(cachedTokenIdentity('kortix_pat_session')).toBeNull();
    expect(cachedTokenIdentity('kortix_pat_session', { allowStale: true })?.agent).toBe(
      'osp-vision-route-agent',
    );
  });

  test('a corrupt cache file is an empty cache, not a crash', () => {
    writeFileSync(join(dir, 'token-identity.json'), '{ not json');
    expect(cachedTokenIdentity('kortix_pat_session')).toBeNull();
  });

  test('a workspace-bound PAT carries the name of its binding workspace', () => {
    const identity = identityFromMe(personMe());
    expect(identity.projectId).toBe('5a1e0c0a-0000-4000-8000-00000000000a');
    expect(identity.workspaceName).toBe('Setup Workspace');
  });

  test('an identity whose account list names no workspace has no workspace name', () => {
    const me = personMe();
    me.accounts = [];
    expect(identityFromMe(me).workspaceName).toBeNull();
  });

  test('labels a token by what it is', () => {
    expect(tokenKindLabel(identityFromMe(agentMe()))).toBe(
      'session token · agent osp-vision-route-agent',
    );
    expect(
      tokenKindLabel({
        authType: 'supabase',
        agent: null,
        projectId: null,
        sessionId: null,
        permissions: null,
        userId: 'u',
        userEmail: 'a@b.c',
        workspaceName: null,
      }),
    ).toBe('supabase');
    expect(formatGrantList('all')).toBe('all');
    expect(formatGrantList([])).toBe('none');
    expect(formatGrantList(null)).toBe('ungated');
    expect(formatGrantList(['project.secret.read'])).toBe('project.secret.read');
  });
});

describe('permission-denial identity footer', () => {
  function captureStderr(): { output: () => string; restore: () => void } {
    const original = process.stderr.write.bind(process.stderr);
    let buffer = '';
    (process.stderr as unknown as { write: (chunk: string) => boolean }).write = (chunk) => {
      buffer += chunk;
      return true;
    };
    return {
      output: () => buffer,
      restore: () => {
        (process.stderr as unknown as { write: typeof original }).write = original;
      },
    };
  }

  test('names the agent, its grant, and where to change it', async () => {
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());
    recordPermissionDenial(403, undefined, refusedCredential());

    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    const out = cap.output();

    expect(out).toContain('session token · agent osp-vision-route-agent');
    expect(out).toContain('project.secret.read, project.secret.write');
    expect(out).toContain('agents.osp-vision-route-agent.kortix_permissions');
  });

  /** The refused credential the footer resolves the identity from. A dead
   *  local port keeps the live `/accounts/me` re-derivation fast and
   *  hermetic — the cached identity below is what the footer prints. */
  function refusedCredential() {
    return { host: 'http://127.0.0.1:9', token: 'kortix_pat_session' };
  }

  async function footerFor(detail: { code?: string; action?: string; reason?: string }): Promise<string> {
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());
    recordPermissionDenial(403, detail, refusedCredential());
    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    return cap.output();
  }

  test('agent_scope_insufficient names the action and the manifest key to change', async () => {
    const out = await footerFor({ code: 'agent_scope_insufficient', action: 'project.file.read' });
    expect(out).toContain('project.file.read');
    expect(out).toContain('agents.osp-vision-route-agent.kortix_permissions');
  });

  test('a refusal that carries an ask prints that exact ask line, for any type and code', async () => {
    const ask = 'kortix access ask connector stripe --reason "<why>"';
    const detail = denialDetailFromBody({
      ok: false, status: 'denied', reason: 'connector_not_assigned', code: 'connector_not_assigned',
      request_access: { resource_type: 'connector', resource_id: 'stripe', level: 'use' }, ask,
    });
    expect(detail.ask).toBe(ask);
    const out = await footerFor(detail);
    expect(out).toContain(ask);
    expect(out).not.toContain('kortix.yaml');
  });

  test('a body with request_access and no ask line still yields the ask; a forged ask is ignored', () => {
    expect(denialDetailFromBody({ code: 'agent_app_not_granted', request_access: { resource_type: 'app', resource_id: 'dashboards', level: 'use' } }).ask)
      .toBe('kortix access ask app dashboards --reason "<why>"');
    expect(denialDetailFromBody({ code: 'x', request_access: { resource_type: 'folder', resource_id: 'd1:/finance', level: 'write' } }).ask)
      .toBe('kortix access ask folder d1:/finance --level write --reason "<why>"');
    expect(denialDetailFromBody({ code: 'x', ask: 'rm -rf / \u001b[2J' }).ask).toBeUndefined();
    expect(denialDetailFromBody({ code: 'x' }).ask).toBeUndefined();
  });

  test('agent_ceiling_insufficient asks an admin to raise the agent role, never the manifest', async () => {
    const out = await footerFor({ code: 'agent_ceiling_insufficient', action: 'project.file.read' });
    expect(out).toMatch(/ask an admin/i);
    expect(out).toContain('osp-vision-route-agent');
    expect(out).not.toContain('kortix_permissions');
  });

  test('agent_human_only_action hands the step to the person, never to kortix.yaml', async () => {
    const out = await footerFor({ code: 'agent_human_only_action', action: 'project.delete' });
    expect(out).toMatch(/hand the person the link/i);
    expect(out).not.toContain('kortix_permissions');
  });

  test('session_repository_access_denied names the workspace layer, not the token grant', async () => {
    const out = await footerFor({ code: 'session_repository_access_denied' });
    expect(out).toContain('workspace repository access denied');
    expect(out).toContain('(not the cause)');
    // Decided again from the current kortix.yaml: a merged grant fixes the running session.
    expect(out).toMatch(/merge project\.gitops\.read into the agent's kortix_permissions; this session uses it from its next call/);
    expect(out).not.toMatch(/start a new session/);
  });

  test('session_repository_access_denied with reason git_needs_manage sends the person to config pull/push, never to kortix_permissions', async () => {
    // View mode (Drive-style access, owner decision M1): git is admin-only and no grant changes it.
    const detail = denialDetailFromBody({ error: true, status: 403, code: 'session_repository_access_denied', reason: 'git_needs_manage', message: 'session workspace does not allow repository access' });
    expect(detail.reason).toBe('git_needs_manage');
    const out = await footerFor(detail);
    expect(out).toContain('git is admin-only');
    expect(out).toContain('kortix config pull');
    expect(out).not.toContain('kortix_permissions');
    expect(out).not.toMatch(/merge project\.gitops\.read/);
  });

  test('an older server\'s bare workspace message gets the same remedy', async () => {
    const out = await footerFor(denialDetailFromBody({ error: true, message: 'session workspace does not allow repository access', status: 403 }));
    expect(out).toContain('workspace repository access denied');
    expect(out).toMatch(/merge project\.gitops\.read/);
  });

  test('any other code names the code and never sends the agent to kortix.yaml', async () => {
    const out = await footerFor({ code: 'no_project_membership', action: 'project.file.read' });
    expect(out).toContain('no_project_membership');
    expect(out).toContain('kortix whoami --token-only');
    expect(out).not.toContain('kortix_permissions');
  });

  test('credential_fence_refused names the credential, never kortix_permissions', async () => {
    const out = await footerFor({ code: 'credential_fence_refused' });
    expect(out).toContain('bound to one workspace');
    expect(out).not.toContain('kortix_permissions');
  });

  test('a workspace-bound PAT fence refusal names the binding workspace and the working path', async () => {
    rememberTokenIdentity('kortix_pat_workspace', personMe());
    recordPermissionDenial(403, { code: 'credential_fence_refused' }, {
      host: 'http://127.0.0.1:9',
      token: 'kortix_pat_workspace',
    });
    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    const out = cap.output();
    // The workspace's NAME, not just "one workspace": the customer can go
    // straight to the minting surface and pick the account-wide scope.
    expect(out).toContain('Setup Workspace');
    expect(out).toMatch(/personal key/i);
    expect(out).not.toContain('kortix_permissions');
  });

  test('a workspace name carrying escape sequences or control characters prints scrubbed', async () => {
    const hostile = personMe();
    hostile.accounts = [
      {
        account_id: 'acc_123',
        workspace_id: '5a1e0c0a-0000-4000-8000-00000000000a',
        slug: 'acc123',
        // Tenant-settable via a rename: an escape sequence that recolors or
        // moves the cursor, a cursor-report CSI, and a raw control byte.
        name: 'Evil\u001b[31mWorkspace\u001b[6n\u0007',
        role: 'owner',
      },
    ];
    rememberTokenIdentity('kortix_pat_hostile', hostile);
    recordPermissionDenial(403, { code: 'credential_fence_refused' }, {
      host: 'http://127.0.0.1:9',
      token: 'kortix_pat_hostile',
    });
    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    const out = cap.output();
    // The name still reads as text; nothing in it may act on the terminal:
    // the escape sequences are gone and the control byte is replaced.
    expect(out).toContain('EvilWorkspace?');
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0007');
  });

  test('a fence refusal without a workspace name keeps the generic remedy', async () => {
    const stale = personMe();
    stale.accounts = [];
    rememberTokenIdentity('kortix_pat_workspace', stale);
    recordPermissionDenial(403, { code: 'credential_fence_refused' }, {
      host: 'http://127.0.0.1:9',
      token: 'kortix_pat_workspace',
    });
    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    const out = cap.output();
    expect(out).toContain('bound to one workspace');
    expect(out).not.toContain('kortix_permissions');
  });

  test('a shared-account refusal names the personal key, never --workspace or kortix_permissions', async () => {
    for (const body of [
      { code: 'token_account_shared', action: 'member.read' },
      { code: 'credential_fence_refused', check: 'account-wider-than-workspace' },
    ]) {
      resetPermissionDenial();
      const out = await footerFor(denialDetailFromBody(body));
      expect(out).toContain('kortix login');
      expect(out).toContain('personal key');
      expect(out).not.toContain('kortix_permissions');
      expect(out).not.toContain('Run it in that workspace');
    }
  });

  test('an older server\'s untyped fence message gets the fence remedy', async () => {
    const out = await footerFor(
      denialDetailFromBody({ message: 'Project-scoped token cannot list projects [check=token-project-scope:project-list]' }),
    );
    expect(out).toContain('bound to one workspace');
    expect(out).not.toContain('kortix_permissions');
  });

  test('a 403 body names the action by its workspace name', () => {
    expect(denialDetailFromBody({ code: 'agent_scope_insufficient', action: 'project.file.read' }).action).toBe('workspace.file.read');
    expect(
      denialDetailFromBody({ code: 'agent_scope_insufficient', action: 'project.file.read', workspace_action: 'workspace.file.read' }).action,
    ).toBe('workspace.file.read');
  });

  test('a grant that already holds the action is never told to add it', async () => {
    expect(grantHolds(['workspace.file.read'], 'project.file.read')).toBe(true);
    expect(grantHolds(['project.file.read'], 'workspace.file.read')).toBe(true);
    expect(grantHolds(['*'], 'workspace.members.manage')).toBe(true);
    expect(grantHolds(['workspace.read'], 'workspace.members.manage')).toBe(false);
  });

  test('CR_AGENT_GOVERNANCE_CHANGE from an older server says a person must merge it', async () => {
    const out = await footerFor({ code: 'CR_AGENT_GOVERNANCE_CHANGE', action: 'project.gitops.merge' });
    expect(out).toMatch(/ask a person to merge it/i);
    expect(out).not.toContain('kortix_permissions');
  });

  test('prints nothing when no call was refused', async () => {
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());

    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    expect(cap.output()).toBe('');
  });

  test('a refusal recorded without the refused credential prints nothing — never the active host\'s identity', async () => {
    // KRTX-1564: the footer exists to name the REFUSED credential. With no
    // credential on the record it cannot name anything honestly; the active
    // host's identity is a different credential (inside a sandbox, the
    // injected session token) and naming it sent the customer looking at an
    // unrelated token row.
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());
    recordPermissionDenial(403);

    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    expect(cap.output()).toBe('');
  });

  test('a non-identity status is not recorded', async () => {
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());
    recordPermissionDenial(404);
    recordPermissionDenial(500);

    const cap = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      cap.restore();
    }
    expect(cap.output()).toBe('');
  });

  test('the footer is emitted once per command', async () => {
    process.env.KORTIX_API_URL = 'https://api.kortix.com';
    process.env.KORTIX_TOKEN = 'kortix_pat_session';
    rememberTokenIdentity('kortix_pat_session', agentMe());
    recordPermissionDenial(403, undefined, refusedCredential());
    recordPermissionDenial(403);

    const first = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      first.restore();
    }
    const second = captureStderr();
    try {
      await printPermissionDenialIdentity();
    } finally {
      second.restore();
    }

    expect(first.output()).toContain('osp-vision-route-agent');
    expect(second.output()).toBe('');
  });
});

describe('validation issues for a program', () => {
  // QualiLoop on dev: kortix.yaml issues carry `path` as a string ("agents.x.tools"), so
  // `path.join` threw and My Kortix saw a TypeError instead of what to fix in its agent.
  test('a string path, an array path and no path each name the field', () => {
    const body = { issues: [
      { path: 'agents.writer.tools', message: 'unknown tool "question"' },
      { path: ['behavior', 'prompt'], message: 'Required' },
      { message: 'invalid' },
    ] };
    expect(withIssues('Validation failed', body)).toBe(
      'Validation failed (agents.writer.tools: unknown tool "question"; behavior.prompt: Required; (body): invalid)',
    );
  });

  test('an issue the message already names is not repeated', () => {
    const message = 'agents.x.skills: not registered under `skills`: all.';
    expect(withIssues(message, { issues: [{ path: 'agents.x.skills', message: 'not registered under `skills`: all.' }] })).toBe(message);
  });
});
