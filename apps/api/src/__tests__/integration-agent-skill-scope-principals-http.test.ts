/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent and skill scope asks IAM about the request's own
 * actor, so each principal keeps the answer IAM gives it.
 *
 * The workspace declares the `writer` agent (`agents/writer.md`) and the
 * `notes` skill (`skills/notes/`), both granted to one member (IN). OUT, a
 * project manager the grants leave out, gets no file of either.
 * A service account bearer (`kortix_sa_`) with a project role that reads
 * files is a service account to IAM, not a person: IAM lets it use every
 * agent and skill, so the scope hides no file from it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { iamPolicies, iamRoleActions, iamRoles } from '@kortix/db';
import { db } from '../shared/db';
import { app } from '../index';
import { PROJECT_ACTIONS } from '../iam';
import { createServiceAccount } from '../repositories/service-accounts';
import { scopedProject, type ScopedProject } from './helpers/agent-skill-scope-workspace';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const WRITER = 'You write. Private prompt.\n';
const NOTES = '---\nname: notes\ndescription: Keep private notes.\n---\nBody.\n';
const MANIFEST = 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n';
const PRIVATE = ['agents/writer.md', 'skills/notes/SKILL.md'];

let upstream: LocalGitUpstream;
let p: ScopedProject;
let serviceAccountBearer = '';

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-principals-http');
  upstream = createLocalGitUpstream('agent-skill-scope-principals', {
    'kortix.yaml': MANIFEST,
    'agents/writer.md': WRITER,
    'agents/editor.md': 'You edit.\n',
    'skills/notes/SKILL.md': NOTES,
    'docs/guide.md': 'A guide.\n',
  });
  p = await scopedProject('agent-skill-scope-principals', upstream.repoUrl, [['agent', 'writer'], ['skill', 'notes']]);
  const serviceAccount = await createServiceAccount({ accountId: p.accountId, name: `scope-reader-${crypto.randomUUID()}`, createdBy: p.users.OWNER });
  serviceAccountBearer = serviceAccount.secret;
  // Its authority is exactly its own assignments: a project role that reads the workspace, its files, its agents and its skills.
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: p.accountId, key: `scope-reader-${roleId.slice(0, 8)}`, name: 'Scope reader', scopeType: 'project' });
  await db.insert(iamRoleActions).values([PROJECT_ACTIONS.PROJECT_READ, PROJECT_ACTIONS.PROJECT_FILE_READ, PROJECT_ACTIONS.PROJECT_AGENT_READ, PROJECT_ACTIONS.PROJECT_SKILL_READ].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: p.accountId, principalType: 'token', principalId: serviceAccount.serviceAccountId, roleId, scopeType: 'project', scopeId: p.projectId });
});

afterAll(async () => {
  await p?.remove();
  upstream?.remove();
});

const asServiceAccount = async (path: string) => {
  const res = await app.request(`/v1/projects/${p.projectId}${path}`, { headers: { Authorization: `Bearer ${serviceAccountBearer}` } });
  return { status: res.status, body: (await res.json()) as any };
};

describe('the scope asks IAM about the request actor', () => {
  test('a service account bearer reads every agent and skill file, and detail lists every agent and skill; OUT does not', async () => {
    for (const path of PRIVATE) {
      expect([path, await p.jsonAs('OUT', `/files/content?path=${path}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    }
    const listed = await asServiceAccount('/files');
    expect([listed.status, (listed.body as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, expect.arrayContaining(PRIVATE)]);
    const writer = await asServiceAccount('/files/content?path=agents/writer.md');
    expect([writer.status, writer.body.content]).toEqual([200, WRITER]);
    const notes = await asServiceAccount('/files/content?path=skills/notes/SKILL.md');
    expect([notes.status, notes.body.content]).toEqual([200, NOTES]);
    const detail = await asServiceAccount('/detail');
    expect([detail.status, (detail.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, expect.arrayContaining(PRIVATE)]);
    expect((detail.body.config.agents as Array<{ name: string }>).map((a) => a.name)).toEqual(expect.arrayContaining(['writer', 'editor']));
    expect((detail.body.config.skills as Array<{ name: string }>).map((s) => s.name)).toContain('notes');
  });
});
