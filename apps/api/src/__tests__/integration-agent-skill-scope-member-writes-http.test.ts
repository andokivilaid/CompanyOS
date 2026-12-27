/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the routes that name an agent or a skill, for a member-tier
 * caller (`helpers/member-tier-workspace.ts`). The one grant row gives the
 * `notes` skill to the manager. IAM closes to a member-tier caller every
 * agent, which no grant row names, and `notes`.
 * - A route that writes by agent name hides only an agent the head config
 *   declares and IAM closes (`hiddenResourcesForWrite`). WRITER, a member
 *   with the writes by name through a custom role, creates an agent the head
 *   config does not declare, grants a secret to one (which creates it), and
 *   clears the stale model pin of one. A declared agent IAM closes to WRITER
 *   answers as an undeclared one and is not written, nor made the default
 *   agent. When the head config
 *   cannot decide the scope, every agent IAM closes is hidden, declared or not.
 * - A new agent's prompt file that is the prompt file of an agent IAM closes
 *   (`critic`'s `agents/scribe.md`) is not written: the answer of
 *   `PUT files/content` for a hidden path.
 * - A route that names a skill hides a skill IAM closes: the capabilities
 *   catalog leaves `notes` out for a member-tier caller.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountModelPreferences, projectSecrets } from '@kortix/db';
import { db } from '../shared/db';
import { encryptProjectSecret } from '../projects/secrets';
import { upsertResourceGrant } from '../iam/resource-grants';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const resourceConfigAt = await import('../projects/lib/resource-config-at');

const WRITER_PROMPT = 'You write. Private prompt.\n';
const CRITIC_PROMPT = 'You critique. Private prompt.\n';
const skillFile = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`;
const FILES: Record<string, string> = {
  'kortix.yaml':
    'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\n  critic:\n    prompt_file: agents/scribe.md\nskills:\n  notes: skills/notes\n  pdf: skills/pdf\n',
  'agents/writer.md': WRITER_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'agents/scribe.md': CRITIC_PROMPT,
  'skills/notes/SKILL.md': skillFile('notes'),
  'skills/pdf/SKILL.md': skillFile('pdf'),
};
const PIN = 'synthetic/pinned-model';
const SECRET = 'SCOPE_WRITES_TOKEN';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-writes-http');
  // The secret grant commits the manifest with the git CLI to the local bare upstream, no token.
  process.env.KORTIX_LOCAL_DEV = '1';
  upstream = createLocalGitUpstream('agent-skill-scope-member-writes', FILES);
  w = await memberTierWorkspace('agent-skill-scope-member-writes', upstream.repoUrl);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId: w.users.MANAGER, grantedBy: w.users.OWNER });
  await db.insert(projectSecrets).values({ projectId: w.projectId, identifier: SECRET, name: SECRET, valueEnc: encryptProjectSecret(w.projectId, 'synthetic-value') });
  clearAuthorizeCaches();
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
});

const putConfig = (name: string, prompt: string) => w.send('WRITER', 'PUT', `/agents/${name}/config`, { behavior: { prompt } });
const promptOf = async (name: string) => {
  const res = await w.jsonAs('OWNER', `/agents/${name}/config`);
  return [res.status, res.body.block?.behavior?.prompt ?? null];
};

describe('a route that writes by agent name hides only an agent the head config declares and IAM closes', () => {
  test('PUT agents/:name/config: a member-tier agent writer creates an agent the head config does not declare', async () => {
    const created = await putConfig('drafter', 'You draft.\n');
    expect([created.status, created.body.ok, created.body.agent]).toEqual([200, true, 'drafter']);
    expect(await promptOf('drafter')).toEqual([200, 'You draft.\n']);
  });

  test('PUT agents/:name/config: a declared agent IAM closes to the writer answers 404 agent_not_found and is not written', async () => {
    const hidden = await putConfig('writer', 'Overwritten.\n');
    expect([hidden.status, hidden.body.code]).toEqual([404, 'agent_not_found']);
    expect(JSON.stringify(hidden.body)).not.toContain('Private');
    expect(await promptOf('writer')).toEqual([200, WRITER_PROMPT]);
  });

  test('DELETE model-defaults: a member-tier model writer clears the stale pin of an agent the head config does not declare, and keeps the pin of a declared agent IAM closes', async () => {
    await db.insert(accountModelPreferences).values(
      ['retired-bot', 'writer'].map((agent) => ({ accountId: w.accountId, scope: 'agent', scopeKey: agent, projectId: w.projectId, model: PIN })),
    );
    const ownerPins = async () => (await w.jsonAs('OWNER', '/model-defaults')).body.agentDefaults;
    expect(await ownerPins()).toEqual({ 'retired-bot': PIN, writer: PIN });
    for (const agentName of ['retired-bot', 'writer']) {
      const res = await w.send('WRITER', 'DELETE', `/model-defaults?scope=agent&agentName=${agentName}`);
      expect([agentName, res.status, res.body]).toEqual([agentName, 200, { ok: true, scope: 'agent', agentName }]);
    }
    expect(await ownerPins()).toEqual({ writer: PIN });
  });

  test('the head config cannot decide the scope: every agent IAM closes to the writer answers 404, declared or not, and nothing is written', async () => {
    const undecided = spyOn(resourceConfigAt, 'headDeclaredResources').mockImplementation(() => {
      throw new resourceConfigAt.UndecidedScopeError('synthetic undecided head config');
    });
    try {
      for (const name of ['writer', 'another-bot']) {
        const res = await putConfig(name, 'Overwritten.\n');
        expect([name, res.status, res.body.code]).toEqual([name, 404, 'agent_not_found']);
      }
    } finally {
      undecided.mockRestore();
    }
    expect(await promptOf('writer')).toEqual([200, WRITER_PROMPT]);
    expect((await w.jsonAs('OWNER', '/agents/another-bot/config')).status).toBe(404);
  });

  test('POST secrets/:identifier/grant: a member-tier writer grants a secret to an agent the head config does not declare and gets the answer as for any writer: 200, the agent declared with the secret', async () => {
    const granted = await w.send('WRITER', 'POST', `/secrets/${SECRET}/grant`, { agent: 'courier' });
    expect([granted.status, granted.body]).toEqual([200, { identifier: SECRET, agent: 'courier', already_granted: false, adopted_governance: false }]);
    const created = await w.jsonAs('OWNER', '/agents/courier/config');
    expect([created.status, created.body.block?.secrets]).toEqual([200, [SECRET]]);
  });

  test("PUT agents/:name/config: a new agent's prompt file that is the prompt file of an agent IAM closes answers 404 File not found, and nothing is written", async () => {
    const before = upstream.tip();
    const refused = await putConfig('scribe', 'Overwritten.\n');
    expect([refused.status, refused.body]).toEqual([404, { error: 'File not found' }]);
    expect(upstream.tip()).toBe(before);
    expect(await promptOf('critic')).toEqual([200, CRITIC_PROMPT]);
  });

  test('PUT default-agent: a declared agent IAM closes to a member-tier agent writer gets the answer for an undeclared agent and is not made the default; the owner makes it the default', async () => {
    const setDefault = (who: Who, agent: string) => w.send(who, 'PUT', '/default-agent', { agent });
    const before = upstream.tip();
    const hidden = await setDefault('WRITER', 'writer');
    const unknown = await setDefault('WRITER', 'nobody');
    expect([unknown.status, unknown.body.code]).toEqual([400, 'invalid_config']);
    expect([hidden.status, hidden.body]).toEqual([400, JSON.parse(JSON.stringify(unknown.body).replaceAll('nobody', 'writer'))]);
    expect(upstream.tip()).toBe(before);
    const owner = await setDefault('OWNER', 'writer');
    expect([owner.status, owner.body]).toEqual([200, { ok: true, default_agent: 'writer' }]);
  });
});

describe('a route that names a skill hides a skill IAM closes', () => {
  test('GET capabilities: a member-tier caller does not get the skill granted to the manager; the manager does', async () => {
    const projectSkills = async (who: Who) => {
      const res = await w.jsonAs(who, '/capabilities');
      expect([who, res.status]).toEqual([who, 200]);
      return (res.body.skills as Array<{ group: string; id: string }>).filter((s) => s.group === 'project').map((s) => s.id);
    };
    expect(await projectSkills('PLAIN')).toEqual(['pdf']);
    expect(await projectSkills('MANAGER')).toEqual(['notes', 'pdf']);
  });
});
