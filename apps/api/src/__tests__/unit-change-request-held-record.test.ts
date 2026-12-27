/**
 * A held change's record (`metadata.held_change`) as a reader in view mode
 * reads it (Drive-style Access Plan A4.5, projects/change-requests.ts
 * `serializeChangeRequest` with `hidden`): `requires` names no path, agent
 * or skill whose Files tree path the reader may not read, an entry of an
 * unknown shape is left out (fail closed), and `detail` is always null: the
 * sentence can quote an agent or a skill by name. The auto-merge record
 * names no reason and no agent the reader may not read, and a secret
 * override names no file. Without `hidden` the record is served whole.
 * Every value is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { serializeChangeRequest } from '../projects/change-requests';

const AT = new Date('2026-12-12T00:00:00.000Z');

/** A held person's suggestion whose record is `record`, with `metadata` added. */
const row = (record: Record<string, unknown>, metadata: Record<string, unknown> = {}) =>
  ({
    crId: '00000000-0000-4000-8000-000000000001',
    accountId: '00000000-0000-4000-8000-000000000002',
    projectId: '00000000-0000-4000-8000-000000000003',
    number: 1,
    title: 'Synthetic suggestion',
    description: null,
    baseRef: 'main',
    headRef: 'held:person',
    status: 'open',
    headCommitSha: null,
    baseCommitSha: null,
    originSessionId: null,
    createdBy: '00000000-0000-4000-8000-000000000004',
    mergedAt: null,
    mergedBy: null,
    mergeCommitSha: null,
    closedAt: null,
    closedBy: null,
    revertCommitSha: null,
    revertedBy: null,
    revertedAt: null,
    metadata: { held_change: { base: 'vc_1', author: { kind: 'user', id: null, label: 'Synthetic' }, reason: 'config_level_insufficient', revision: 1, ...record }, ...metadata },
    createdAt: AT,
    updatedAt: AT,
  }) as never;

/** The served record of `record` for a reader who may not read `hiddenTrees`. */
const served = (record: Record<string, unknown>, hiddenTrees: readonly string[] | null) =>
  serializeChangeRequest(row(record), null, hiddenTrees === null ? null : (tree) => hiddenTrees.includes(tree)).metadata.held_change as Record<string, unknown>;

const REQUIRES = {
  paths: [
    { tree: '/Config/docs/open.md', need: 'write' },
    { tree: '/Config/kortix.yaml', need: 'write' },
  ],
  actions: ['project.file.write'],
  agents: ['b', 'secret-agent'],
  skills: ['notes', 'closed-skill'],
  reads: ['/Config/docs/open.md', '/Config/kortix.yaml'],
};
const HIDDEN = ['/Config/docs/open.md', '/Config/agents/secret-agent.yaml', '/Config/skills/closed-skill'];

describe('a held change record for a reader in view mode', () => {
  test('requires leaves out each hidden path, agent and skill; the detail is null', () => {
    expect(served({ requires: REQUIRES, detail: 'Saving this change needs write on /Config/kortix.yaml.' }, HIDDEN)).toMatchObject({
      requires: {
        paths: [{ tree: '/Config/kortix.yaml', need: 'write' }],
        actions: ['project.file.write'],
        agents: ['b'],
        skills: ['notes'],
        reads: ['/Config/kortix.yaml'],
      },
      detail: null,
    });
  });

  test('a detail that names only readable paths and quotes a hidden agent by name is null; a session\'s record stores no requires', () => {
    const detail = 'Saving this change needs write on /Config/agents/b.yaml. Its author has read there. Agent "worker" does not hold every grant of agent "secret-agent".';
    const record = served({ detail }, HIDDEN);
    expect([record.requires, record.detail]).toEqual([undefined, null]);
  });

  test('an entry of an unknown shape is left out', () => {
    const requires = { paths: [{ path: 'kortix.yaml' }, { tree: '/Config/kortix.yaml', need: 'write' }], actions: [], agents: [7], skills: [] };
    expect(served({ requires, detail: 'Saving this change needs write on /Config/kortix.yaml.' }, [])).toMatchObject({
      requires: { paths: [{ tree: '/Config/kortix.yaml', need: 'write' }], agents: [] },
      detail: null,
    });
  });

  test('nothing hidden: requires is served as stored, and the detail is null', () => {
    const record = served({ requires: REQUIRES, detail: 'Saving this change needs write on /Config/docs/open.md. Its author has read there.' }, []);
    expect([record.requires, record.detail]).toEqual([REQUIRES, null]);
  });

  test('no reader filter (outside view mode, or a reader of every file): the record is served whole', () => {
    const record = { requires: REQUIRES, detail: 'Saving this change needs write on /Config/docs/open.md. Its author has read there.' };
    expect(served(record, null)).toMatchObject(record);
  });
});

/** The auto-merge record and the secret override of a request, as a reader who may not read `hiddenTrees` reads them. */
const records = (hiddenTrees: readonly string[] | null) => {
  const metadata = {
    auto_merge: { status: 'held', code: 'served_from_config_volume', reason: 'This workspace is served from its config volume (agents/secret-agent.yaml).', agent: 'secret-agent', head_commit_sha: 'a'.repeat(40), checked_at: AT.toISOString() },
    secret_override: { by: 'synthetic', at: AT.toISOString(), findings: [{ commit: 'b'.repeat(12), file: 'agents/secret-agent.yaml', line: 3, rule: 'github-token' }], findings_total: 1 },
  };
  const out = serializeChangeRequest(row({}, metadata), null, hiddenTrees === null ? null : (tree) => hiddenTrees.includes(tree));
  return { auto_merge: out.auto_merge, secret_override: out.metadata.secret_override };
};

describe('a request\'s auto-merge record and secret override for a reader in view mode', () => {
  test('the reason is null, a hidden agent is null, and the override names no file; its count stays', () => {
    expect(records(HIDDEN)).toMatchObject({
      auto_merge: { status: 'held', code: 'served_from_config_volume', reason: null, agent: null },
      secret_override: { findings: [], findings_total: 1 },
    });
  });

  test('an agent the reader reads stays named; the reason and the files do not', () => {
    expect(records([])).toMatchObject({ auto_merge: { reason: null, agent: 'secret-agent' }, secret_override: { findings: [], findings_total: 1 } });
  });

  test('no reader filter: both as stored', () => {
    const { auto_merge, secret_override } = records(null);
    expect([auto_merge?.reason, auto_merge?.agent, (secret_override as { findings: unknown[] }).findings.length]).toEqual([
      'This workspace is served from its config volume (agents/secret-agent.yaml).',
      'secret-agent',
      1,
    ]);
  });
});
