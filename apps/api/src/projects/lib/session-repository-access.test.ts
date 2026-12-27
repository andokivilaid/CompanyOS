/**
 * A session's repository access follows its agent's CURRENT grant
 * (session-repository-access.ts): decided again, both ways, never widened on a
 * failed read.
 */
import { describe, expect, test } from 'bun:test';
import { extractAgents, type LoadedAgents } from '../agents';
import { parseManifestString } from '../triggers';
import {
  refreshSessionRepositoryAccess,
  type RefreshRepositoryAccessDeps,
  type SessionRepositoryAccessRow,
} from './session-repository-access';

const agents = (permissions: string): LoadedAgents =>
  extractAgents(
    parseManifestString(`default_agent: w\nagents:\n  w:\n    kortix_permissions: ${permissions}\n`, 'kortix.yaml'),
  );
const GRANTED = agents('[project.gitops.read]');
const WITHHELD = agents('[project.read]');

const OFF = { repository_access: false, workspace_mode: 'runtime' };
const ON = { repository_access: true, workspace_mode: 'branch' };

function session(metadata: unknown, createdBy: string | null = 'person-1'): SessionRepositoryAccessRow {
  return { sessionId: 's-1', projectId: 'p-1', accountId: 'a-1', agentName: 'w', createdBy, metadata };
}

function harness(opts: {
  loaded: LoadedAgents | null | Error;
  personMayRead?: boolean;
  serviceAccounts?: string[];
}) {
  const writes: Array<[string, boolean]> = [];
  const deps: RefreshRepositoryAccessDeps = {
    loadAgents: async () => {
      if (opts.loaded instanceof Error) throw opts.loaded;
      return opts.loaded;
    },
    isServiceAccount: async (_account, id) => (opts.serviceAccounts ?? []).includes(id),
    launcherMayRead: async () => opts.personMayRead ?? true,
    persist: async (sessionId, access) => {
      writes.push([sessionId, access]);
    },
  };
  return { deps, writes };
}

describe('refreshSessionRepositoryAccess', () => {
  test('a grant merged after the session started turns its access on and stores it', async () => {
    const { deps, writes } = harness({ loaded: GRANTED });
    expect(await refreshSessionRepositoryAccess(session(OFF), {}, deps)).toBe(true);
    expect(writes).toEqual([['s-1', true]]);
  });

  test('a grant removed after the session started turns its access off and stores it', async () => {
    const { deps, writes } = harness({ loaded: WITHHELD });
    expect(await refreshSessionRepositoryAccess(session(ON), {}, deps)).toBe(false);
    expect(writes).toEqual([['s-1', false]]);
  });

  test('a refusing gate (only: grant) never turns a stored true off, and reads nothing', async () => {
    const { deps, writes } = harness({ loaded: new Error('must not be read') });
    expect(await refreshSessionRepositoryAccess(session(ON), { only: 'grant' }, deps)).toBe(true);
    expect(writes).toEqual([]);
  });

  test('an unchanged decision writes nothing', async () => {
    const { deps, writes } = harness({ loaded: GRANTED });
    expect(await refreshSessionRepositoryAccess(session(ON), {}, deps)).toBe(true);
    expect(writes).toEqual([]);
  });

  test('the launching person must still read the files', async () => {
    const { deps, writes } = harness({ loaded: GRANTED, personMayRead: false });
    expect(await refreshSessionRepositoryAccess(session(OFF), {}, deps)).toBe(false);
    expect(writes).toEqual([]);
  });

  test('a session with no recorded launcher never gains access', async () => {
    const { deps } = harness({ loaded: GRANTED });
    expect(await refreshSessionRepositoryAccess(session(OFF, null), {}, deps)).toBe(false);
  });

  test("a trigger run owned by the agent's service account is governed by the grant alone", async () => {
    const { deps, writes } = harness({ loaded: GRANTED, personMayRead: false, serviceAccounts: ['sa-1'] });
    expect(await refreshSessionRepositoryAccess(session(OFF, 'sa-1'), {}, deps)).toBe(true);
    expect(writes).toEqual([['s-1', true]]);
  });

  test('a kortix.yaml that cannot be read keeps the stored value in both directions', async () => {
    for (const stored of [OFF, ON]) {
      const { deps, writes } = harness({ loaded: new Error('mirror fetch failed') });
      expect(await refreshSessionRepositoryAccess(session(stored), {}, deps)).toBe(stored.repository_access);
      expect(writes).toEqual([]);
    }
  });

  test('a project with no default branch keeps the stored value', async () => {
    const { deps, writes } = harness({ loaded: null });
    expect(await refreshSessionRepositoryAccess(session(OFF), {}, deps)).toBe(false);
    expect(writes).toEqual([]);
  });
});
