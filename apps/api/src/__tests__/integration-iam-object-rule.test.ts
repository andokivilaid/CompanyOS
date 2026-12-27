/**
 * Integration test (real local DB): `objectRuleFor` is the object rule of
 * `filterAccessibleObjects` for one actor, project and object type. Its
 * `usable` answers as `filterAccessibleObjects` for every id, and its
 * `everyUsable` is true exactly when `usable` passes every id, whatever the
 * id. The agent and skill scope of the file routes reads no config for an
 * actor whose agent and skill rules are both `everyUsable`, so each case
 * checks both answers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projects, serviceAccounts } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { db } from '../shared/db';
import { filterAccessibleObjects, objectRuleFor, upsertResourceGrant } from '../iam';
import { actorForServiceAccount, actorForUser, type Actor } from '../iam/actor';
import { insertIntoView } from './helpers/compat-views';
import { runWithContext } from '../lib/request-context';
import { setImpersonationContext } from '../shared/impersonation';

/** An account holds one project: GRANTED_PROJECT, with one agent grant row (GRANTED, to `grantee`). */
const ACCOUNT = crypto.randomUUID();
const GRANTED_PROJECT = crypto.randomUUID();
/** The account of OPEN_PROJECT, which has no grant row. */
const OPEN_ACCOUNT = crypto.randomUUID();
const OPEN_PROJECT = crypto.randomUUID();
const OTHER_ACCOUNT = crypto.randomUUID();
/** A split-pending account: it holds two workspaces, so a member of it reaches neither without a project role. */
const SPLIT_ACCOUNT = crypto.randomUUID();
const SPLIT_PROJECT = crypto.randomUUID();
const ACCOUNT_OF: Record<string, string> = { [GRANTED_PROJECT]: ACCOUNT, [OPEN_PROJECT]: OPEN_ACCOUNT };
const SERVICE = crypto.randomUUID();
const OPERATOR = crypto.randomUUID();
const GRANTED = 'granted-bot';
/** Every id each case asks about: a granted agent, an agent no grant names, and My Kortix. */
const IDS = [GRANTED, 'open-bot', MY_KORTIX_AGENT_NAME];

/** A person in both accounts with `role`, and in both projects with `projectRole`. */
async function seedMember(role: 'owner' | 'admin' | 'member', opts: { superAdmin?: boolean; projectRole?: 'manager' | 'member' } = {}) {
  const userId = crypto.randomUUID();
  for (const [projectId, accountId] of Object.entries(ACCOUNT_OF)) {
    await insertIntoView(db, accountMembers, { userId, accountId, accountRole: role, ...(opts.superAdmin ? { isSuperAdmin: true } : {}) });
    if (opts.projectRole) await insertIntoView(db, projectMembers, { accountId, projectId, userId, projectRole: opts.projectRole });
  }
  return userId;
}

/** `userId` as a person, asked about the account of `projectId`. */
const person = (userId: string, projectId: string) => actorForUser(userId, ACCOUNT_OF[projectId]!);

/** The rule's answers for the agents of `projectId`, after checking that `usable` agrees with `filterAccessibleObjects`. */
async function agentRule(actor: Actor, projectId: string): Promise<{ every: boolean; usable: string[] }> {
  const [rule, filtered] = await Promise.all([
    objectRuleFor(actor, projectId, 'agent'),
    filterAccessibleObjects(actor, projectId, 'agent', IDS),
  ]);
  const usable = IDS.filter((id) => rule.usable(id));
  expect(usable).toEqual(filtered);
  if (rule.everyUsable) expect(usable).toEqual(IDS);
  return { every: rule.everyUsable, usable };
}

/** The same, inside a request where a platform operator acts as `target`. */
function actingAs<T>(target: string, run: () => Promise<T>): Promise<T> {
  return runWithContext('GET', '/v1/projects', () => {
    setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: target, impersonatorUserId: OPERATOR });
    return run();
  });
}

let grantee = '';

beforeAll(async () => {
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'object-rule-test' },
    { accountId: OPEN_ACCOUNT, name: 'object-rule-open' },
    { accountId: OTHER_ACCOUNT, name: 'object-rule-other' },
    { accountId: SPLIT_ACCOUNT, name: 'object-rule-split' },
  ]);
  await db.insert(projects).values([
    { projectId: GRANTED_PROJECT, accountId: ACCOUNT, name: 'granted', repoUrl: 'https://example.com/granted.git' },
    { projectId: OPEN_PROJECT, accountId: OPEN_ACCOUNT, name: 'open', repoUrl: 'https://example.com/open.git' },
    { projectId: SPLIT_PROJECT, accountId: SPLIT_ACCOUNT, name: 'split-1', repoUrl: 'https://example.com/split-1.git', splitPending: true },
    { projectId: crypto.randomUUID(), accountId: SPLIT_ACCOUNT, name: 'split-2', repoUrl: 'https://example.com/split-2.git', splitPending: true },
  ]);
  await db.insert(serviceAccounts).values({
    serviceAccountId: SERVICE,
    accountId: ACCOUNT,
    name: 'object-rule-sa',
    secretHash: 'x',
    publicPrefix: `ksa_${SERVICE.slice(0, 8)}`,
  });
  grantee = await seedMember('member', { projectRole: 'member' });
  await upsertResourceGrant({
    accountId: ACCOUNT, projectId: GRANTED_PROJECT, resourceType: 'agent', resourceId: GRANTED,
    principalType: 'member', principalId: grantee, grantedBy: grantee,
  });
});

afterAll(async () => {
  await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, SERVICE));
  for (const accountId of [ACCOUNT, OPEN_ACCOUNT, OTHER_ACCOUNT, SPLIT_ACCOUNT]) {
    await db.delete(projects).where(eq(projects.accountId, accountId));
    await db.delete(accounts).where(eq(accounts.accountId, accountId));
  }
});

const EVERY = { every: true, usable: IDS };
const NONE = { every: false, usable: [] };

describe('objectRuleFor: callers whose rule passes every object', () => {
  test('an account owner, an account admin and a super admin', async () => {
    for (const actor of [person(await seedMember('owner'), GRANTED_PROJECT), person(await seedMember('admin'), GRANTED_PROJECT), person(await seedMember('member', { superAdmin: true }), GRANTED_PROJECT)]) {
      expect(await agentRule(actor, GRANTED_PROJECT)).toEqual(EVERY);
    }
  });

  test('a principal that is not an account member: a service account and an activated agent session', async () => {
    expect(await agentRule(actorForServiceAccount(SERVICE, ACCOUNT), GRANTED_PROJECT)).toEqual(EVERY);
    const agentSession: Actor = {
      userId: crypto.randomUUID(),
      accountId: ACCOUNT,
      credential: { kind: 'agent_session', tokenId: crypto.randomUUID(), projectId: GRANTED_PROJECT, sessionId: crypto.randomUUID(), agentGrant: null, serviceAccountId: SERVICE, activated: true },
      ctx: {},
    };
    expect(await agentRule(agentSession, GRANTED_PROJECT)).toEqual(EVERY);
  });

  test('a platform operator acting as the account; acting as another account, no object', async () => {
    expect(await actingAs(ACCOUNT, () => agentRule(actorForUser(OPERATOR, ACCOUNT), GRANTED_PROJECT))).toEqual(EVERY);
    expect(await actingAs(OTHER_ACCOUNT, () => agentRule(actorForUser(OPERATOR, ACCOUNT), GRANTED_PROJECT))).toEqual(NONE);
  });

  test('a project manager in a project with no grant row: the manager tier opens every ungranted agent', async () => {
    expect(await agentRule(person(await seedMember('member', { projectRole: 'manager' }), OPEN_PROJECT), OPEN_PROJECT)).toEqual(EVERY);
  });
});

describe('objectRuleFor: callers whose rule closes an object', () => {
  test('a project manager a grant row does not name: the granted agent is closed, the rest stay open', async () => {
    expect(await agentRule(person(await seedMember('member', { projectRole: 'manager' }), GRANTED_PROJECT), GRANTED_PROJECT)).toEqual({ every: false, usable: ['open-bot', MY_KORTIX_AGENT_NAME] });
  });

  test('a project member with no grant row: every agent but My Kortix is closed, in a project with grant rows and in one with none', async () => {
    const member = await seedMember('member', { projectRole: 'member' });
    for (const projectId of [GRANTED_PROJECT, OPEN_PROJECT]) {
      expect(await agentRule(person(member, projectId), projectId)).toEqual({ every: false, usable: [MY_KORTIX_AGENT_NAME] });
    }
  });

  test('a project member a grant row names: the granted agent and My Kortix', async () => {
    expect(await agentRule(person(grantee, GRANTED_PROJECT), GRANTED_PROJECT)).toEqual({ every: false, usable: [GRANTED, MY_KORTIX_AGENT_NAME] });
  });

  test('skills are open by default: a project member uses every ungranted skill', async () => {
    const member = person(await seedMember('member', { projectRole: 'member' }), OPEN_PROJECT);
    const rule = await objectRuleFor(member, OPEN_PROJECT, 'skill');
    expect([rule.everyUsable, rule.usable('notes')]).toEqual([true, true]);
    expect(await filterAccessibleObjects(member, OPEN_PROJECT, 'skill', ['notes'])).toEqual(['notes']);
  });

  test('a member of a split-pending account with no project role: no object', async () => {
    const userId = crypto.randomUUID();
    await insertIntoView(db, accountMembers, { userId, accountId: SPLIT_ACCOUNT, accountRole: 'member' });
    expect(await agentRule(actorForUser(userId, SPLIT_ACCOUNT), SPLIT_PROJECT)).toEqual(NONE);
  });

  test('a person outside the account: no object', async () => {
    expect(await agentRule(person(crypto.randomUUID(), GRANTED_PROJECT), GRANTED_PROJECT)).toEqual(NONE);
  });
});
