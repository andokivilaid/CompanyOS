/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): routes outside the agent editor that name an agent or a skill,
 * for a member-tier caller (`helpers/member-tier-workspace.ts`). IAM closes
 * to the member tier `editor` (no grant row), the only declared agent, and
 * `notes` (granted to the manager). The project has the `channels`,
 * `email_channel` and `phone_channel` flags on.
 * - `GET agents/editor/feedback` from PLAIN answers as for an agent with no
 *   reactions, which is the answer for an unknown name. The owner gets the count.
 * - `POST agent-directory/editor/pause` from WRITER answers as for an unknown
 *   agent (404 `agent_not_found`), and `editor` stays active.
 * - `POST skills/remove` of `skills/notes` from WRITER answers as for a folder
 *   no skill registers (400 `Not a project skill folder`) and removes nothing.
 *   The owner removes it.
 * - `PUT default-agent` from WRITER with `editor`, the only declared agent,
 *   answers as for an undeclared name, and nothing is written.
 * - Every writer of a channel's agent asks whether the caller may run the
 *   agent, as a trigger create does:
 *   - `PATCH channels/bindings/:id`, `PATCH channels/email/inboxes/:id` and
 *     `PATCH channels/phone/numbers/:id` from WRITER: 403
 *     `agent_not_accessible`, and the channel keeps no agent. The owner sets it.
 *     `POST channels/email/inboxes` and `POST channels/phone/numbers` with the
 *     agent: 403 `agent_not_accessible` from WRITER before any provider call;
 *     the owner passes the check and gets the next refusal of the input.
 *   - The Slack `/kortix agent` and Teams `/agent` commands from WRITER,
 *     linked in each app: the answer for an undeclared agent, and the channel
 *     keeps no agent. The owner sets it.
 *   - The Telegram `/agent` command (the chat command Discord shares), whose
 *     sender has no Kortix login and whose sessions run as the account owner:
 *     an agent no grant row names is set. An agent a person grant reserves
 *     gets the answer for an unknown name, and nothing is written. A grant to
 *     the whole project opens it again.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { chatChannelBindings, chatInstalls, chatUserIdentities, connectors, projectSessions, projects, sessionMessageReactions } from '@kortix/db';
import { db } from '../shared/db';
import { deleteResourceGrant, upsertResourceGrant } from '../iam/resource-grants';
import { assignRole, revokeAssignment, SYSTEM_ACTOR } from '../iam/assignments';
import { clearAuthorizeCaches } from '../iam/authorize';
import { chatUser, linkChatIdentity } from '../channels/core/identity';
import { runChannelCommand, type CommandReply } from '../channels/core/commands';
import { handleSlashCommand } from '../channels/slack/commands';
import { handleTeamsCommand } from '../channels/teams/commands';
import { parseTeamsCommand } from '../channels/teams/util';
import * as privateReply from '../channels/teams/private-reply';
import { insertEmailInboxAccount, normalizeSenderPolicy, reserveEmailInbox } from '../channels/install-store';
import { insertPhoneNumberAccount, reservePhoneNumber } from '../channels/phone/numbers';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const FILES: Record<string, string> = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': '---\nname: notes\ndescription: The notes skill.\n---\nBody.\n',
};

// Synthetic chat ids: one Slack channel, one Teams channel conversation, one Telegram group.
const SLACK = { teamId: 'T0SCOPECHAT', channelId: 'C0SCOPECHAT', users: { WRITER: 'U0SCOPEWRITER', OWNER: 'U0SCOPEOWNER' } };
const TEAMS = { tenantId: 'tenant-scope-chat', conversationId: '19:scope-chat@thread.tacv2', users: { WRITER: 'aad-scope-writer', OWNER: 'aad-scope-owner' } };
const TELEGRAM = { botId: '9000000001', chatId: '-1009000000001' };
const INBOX_ID = 'inbox-scope-chat';
const NUMBER = '+14155550177';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
let inboxConnection: string;
let numberConnection: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-by-name-http');
  upstream = createLocalGitUpstream('agent-skill-scope-by-name', FILES);
  w = await memberTierWorkspace('agent-skill-scope-by-name', upstream.repoUrl);
  await db.update(projects).set({ metadata: { experimental: { channels: true, email_channel: true, phone_channel: true } } }).where(eq(projects.projectId, w.projectId));
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId: w.users.MANAGER, grantedBy: w.users.OWNER });
  clearAuthorizeCaches();
  // One 👍 on a reply of an `editor` thread.
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: sessionId, agentName: 'editor' });
  await db.insert(sessionMessageReactions).values({ accountId: w.accountId, projectId: w.projectId, sessionId, messageKey: 'reply:turn_1', userId: w.users.OWNER, emoji: '👍' });
  // A shared inbox and a shared number with no agent: what POST inboxes and POST numbers leave, minus the provider calls.
  const scope = { accountId: w.accountId, projectId: w.projectId };
  const [email] = await db.insert(connectors).values({ ...scope, slug: 'kortix_email', name: 'Email', providerType: 'channel', config: { platform: 'email' } }).returning({ connectorId: connectors.connectorId });
  const [phone] = await db.insert(connectors).values({ ...scope, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } }).returning({ connectorId: connectors.connectorId });
  await reserveEmailInbox({ projectId: w.projectId, inboxId: INBOX_ID, email: 'inbox@example.test', agentName: null });
  inboxConnection = (await insertEmailInboxAccount({
    ...scope, connectorId: email!.connectorId, ownerType: 'project', ownerId: null, inboxId: INBOX_ID, email: 'inbox@example.test', displayName: null,
    senderPolicy: normalizeSenderPolicy(null), agentName: null, managed: true, createdByKortix: true, webhookId: null, apiKey: null, webhookSecret: null, createdBy: null,
  })).connectionId;
  await reservePhoneNumber({ projectId: w.projectId, phoneNumber: NUMBER, agentName: null });
  numberConnection = (await insertPhoneNumberAccount({
    ...scope, connectorId: phone!.connectorId, ownerType: 'project', ownerId: null, phoneNumber: NUMBER, numberId: `num-${NUMBER}`, country: 'US',
    numberType: 'local', agentName: null, ownAccount: null, createdByKortix: true, createdBy: null,
  })).connectionId;
  // The chat apps: a channel bound to the project, WRITER and the owner linked in Slack and Teams, the Telegram bot installed.
  await db.insert(chatChannelBindings).values([
    { platform: 'slack', platformTeamId: SLACK.teamId, channelId: SLACK.channelId, projectId: w.projectId },
    { platform: 'teams', platformTeamId: TEAMS.tenantId, channelId: TEAMS.conversationId, projectId: w.projectId },
  ]);
  for (const who of ['WRITER', 'OWNER'] as const) {
    await linkChatIdentity(chatUser('slack', SLACK.teamId, SLACK.users[who]), w.users[who]);
    await linkChatIdentity(chatUser('teams', TEAMS.tenantId, TEAMS.users[who]), w.users[who]);
  }
  await db.insert(chatInstalls).values({ platform: 'telegram', platformTeamId: TELEGRAM.botId, projectId: w.projectId });
});

afterAll(async () => {
  for (const [platform, workspaceId] of [['slack', SLACK.teamId], ['teams', TEAMS.tenantId]] as const) {
    await db.delete(chatUserIdentities).where(and(eq(chatUserIdentities.platform, platform), eq(chatUserIdentities.platformTeamId, workspaceId)));
  }
  await w?.remove();
  upstream?.remove();
});

/** The agent the settings row of a chat names (`chat_channel_bindings`), or undefined when it has no row. */
const agentOfChannel = async (platform: string, workspaceId: string, channelId: string) =>
  (await db.select({ agentName: chatChannelBindings.agentName }).from(chatChannelBindings).where(and(eq(chatChannelBindings.platform, platform), eq(chatChannelBindings.platformTeamId, workspaceId), eq(chatChannelBindings.channelId, channelId))))[0]?.agentName;

describe('a route that names an agent or a skill hides one IAM closes to the caller', () => {
  test('GET agents/editor/feedback: a member-tier caller gets the answer for an agent with no reactions, as for an unknown name; the owner gets the count', async () => {
    const feedback = async (who: Who, agent: string) => {
      const res = await w.jsonAs(who, `/agents/${agent}/feedback`);
      return [res.status, res.body];
    };
    expect(await feedback('OWNER', 'editor')).toEqual([200, { agent: 'editor', up: 1, down: 0, days: 30 }]);
    expect(await feedback('PLAIN', 'editor')).toEqual([200, { agent: 'editor', up: 0, down: 0, days: 30 }]);
    expect(await feedback('PLAIN', 'nobody')).toEqual([200, { agent: 'nobody', up: 0, down: 0, days: 30 }]);
  });

  test('POST agent-directory/editor/pause: a member-tier caller with trigger.update gets the answer for an unknown agent, and editor stays active', async () => {
    const pause = (agent: string) => w.send('WRITER', 'POST', `/agent-directory/${agent}/pause`, { paused: true });
    const hidden = await pause('editor');
    const unknown = await pause('nobody');
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'No agent "editor" in this workspace.', code: 'agent_not_found' }]);
    expect([unknown.status, unknown.body.code]).toEqual([404, 'agent_not_found']);
    const listed = (await w.jsonAs('OWNER', '/agent-directory')).body.agents as Array<{ name: string; status: string }>;
    expect(listed.find((agent) => agent.name === 'editor')?.status).toBe('active');
  });

  test('POST skills/remove: a member-tier skill writer gets the answer for a folder no skill registers, and the folder stays; the owner removes it', async () => {
    const remove = (who: Who, folder: string) => w.send(who, 'POST', '/skills/remove', { folder, confirm: true });
    const before = upstream.tip();
    const hidden = await remove('WRITER', 'skills/notes');
    const unknown = await remove('WRITER', 'skills/nothing');
    expect([hidden.status, hidden.body]).toEqual([400, { error: 'Not a project skill folder' }]);
    expect([unknown.status, unknown.body]).toEqual([400, { error: 'Not a project skill folder' }]);
    expect(upstream.tip()).toBe(before);
    const removed = await remove('OWNER', 'skills/notes');
    expect([removed.status, removed.body.removed]).toEqual([200, ['skills/notes/SKILL.md']]);
  });

  test('PUT default-agent: editor, the only declared agent, gets the answer for an undeclared name from a member-tier agent writer, and nothing is written', async () => {
    const setDefault = (agent: string) => w.send('WRITER', 'PUT', '/default-agent', { agent });
    const before = upstream.tip();
    const hidden = await setDefault('editor');
    const unknown = await setDefault('nobody');
    expect([unknown.status, unknown.body.code, unknown.body.issues?.length]).toEqual([400, 'invalid_config', 1]);
    expect([hidden.status, hidden.body]).toEqual([400, JSON.parse(JSON.stringify(unknown.body).replaceAll('nobody', 'editor'))]);
    expect(upstream.tip()).toBe(before);
  });
});

describe('every writer of a channel agent asks whether the caller may run the agent', () => {
  test('PATCH channels/bindings/:id: a member-tier connector writer gets 403 agent_not_accessible for editor, and the binding keeps no agent; the owner routes the channel to editor', async () => {
    const [binding] = await db
      .insert(chatChannelBindings)
      .values({ platform: 'slack', platformTeamId: 'T0SCOPETEST', channelId: 'C0SCOPETEST', projectId: w.projectId })
      .returning({ bindingId: chatChannelBindings.bindingId });
    const bindingId = binding!.bindingId;
    const route = (who: Who, agentName: string) => w.send(who, 'PATCH', `/channels/bindings/${bindingId}`, { agentName });
    const agentOf = async () => (await db.select({ agentName: chatChannelBindings.agentName }).from(chatChannelBindings).where(eq(chatChannelBindings.bindingId, bindingId)))[0]?.agentName ?? null;
    const refused = await route('WRITER', 'editor');
    expect([refused.status, refused.body.code]).toEqual([403, 'agent_not_accessible']);
    expect(await agentOf()).toBeNull();
    const routed = await route('OWNER', 'editor');
    expect(routed.status).toBe(200);
    expect(await agentOf()).toBe('editor');
  });

  test('POST and PATCH of channels/email/inboxes and channels/phone/numbers: a member-tier connector writer gets 403 agent_not_accessible for editor, and the inbox and the number keep no agent; the owner sets it', async () => {
    // `channel`: the settings row's workspace and channel id, both the inbox id or the number.
    const surfaces = [
      { key: 'inboxes', path: `/channels/email/inboxes/${inboxConnection}`, list: '/channels/email/inboxes', connection: inboxConnection, platform: 'email', channel: INBOX_ID },
      { key: 'numbers', path: `/channels/phone/numbers/${numberConnection}`, list: '/channels/phone/numbers', connection: numberConnection, platform: 'phone', channel: NUMBER },
    ] as const;
    // [surface, status, code, the account's agent, the settings row's agent] for each surface.
    const patchAs = async (who: Who) => {
      const results: unknown[][] = [];
      for (const surface of surfaces) {
        const res = await w.send(who, 'PATCH', surface.path, { agent_name: 'editor' });
        const listed = (await w.jsonAs('OWNER', surface.list)).body[surface.key] as Array<{ connection_id: string; agent_name: string | null }>;
        results.push([surface.key, res.status, res.body.code ?? null, listed.find((row) => row.connection_id === surface.connection)?.agent_name, await agentOfChannel(surface.platform, surface.channel, surface.channel)]);
      }
      return results;
    };
    // A new inbox or number with the agent: the same check, before any provider call. The own keys are never sent:
    // past the check, the inbox has no domain and the number is no number, and the route refuses that next.
    const addAs = async (who: Who) => {
      const inbox = await w.send(who, 'POST', '/channels/email/inboxes', { username: 'scope', api_key: 're_never_sent', agent_name: 'editor' });
      const number = await w.send(who, 'POST', '/channels/phone/numbers', { api_key: 'KEY_never_sent', agent_name: 'editor', phone_number: 'not a number' });
      return [['inboxes', inbox.status, inbox.body.code], ['numbers', number.status, number.body.code]];
    };
    expect(await patchAs('WRITER')).toEqual([
      ['inboxes', 403, 'agent_not_accessible', null, null],
      ['numbers', 403, 'agent_not_accessible', null, null],
    ]);
    expect(await addAs('WRITER')).toEqual([
      ['inboxes', 403, 'agent_not_accessible'],
      ['numbers', 403, 'agent_not_accessible'],
    ]);
    expect(await patchAs('OWNER')).toEqual([
      ['inboxes', 200, null, 'editor', 'editor'],
      ['numbers', 200, null, 'editor', 'editor'],
    ]);
    expect(await addAs('OWNER')).toEqual([
      ['inboxes', 400, 'invalid_domain'],
      ['numbers', 400, 'invalid_phone_number'],
    ]);
  });

  test('the Slack and Teams agent commands: a member-tier connector writer gets the answer for an undeclared agent for editor, and the channel keeps no agent; the owner sets it', async () => {
    const slack = async (who: 'WRITER' | 'OWNER', name: string) =>
      (await handleSlashCommand('agent', name, { teamId: SLACK.teamId, channelId: SLACK.channelId, slackUserId: SLACK.users[who], command: '/kortix' })).text;
    const cards: Array<{ body: Array<{ text?: string }> }> = [];
    const replies = spyOn(privateReply, 'replyPrivately').mockImplementation(async (_ref, _activity, card) => {
      cards.push(card as (typeof cards)[number]);
      return 'card-1';
    });
    const teams = async (who: 'WRITER' | 'OWNER', name: string) => {
      const text = `/agent ${name}`;
      const activity = {
        type: 'message',
        id: `act-${crypto.randomUUID()}`,
        text,
        serviceUrl: 'https://smba.example.test/teams/',
        conversation: { id: TEAMS.conversationId, tenantId: TEAMS.tenantId, conversationType: 'channel' },
        from: { id: `29:${TEAMS.users[who]}`, aadObjectId: TEAMS.users[who], name: 'Someone' },
        recipient: { id: '28:bot' },
      };
      await handleTeamsCommand({ command: parseTeamsCommand(text)!, activity: activity as never, tenantId: TEAMS.tenantId, projectId: w.projectId });
      return cards.at(-1)?.body.map((element) => element.text).join('\n');
    };
    // Each app's reply to `who` setting `name`, and each channel's agent after it.
    const commandAs = async (who: 'WRITER' | 'OWNER', name: string) => ({
      slack: await slack(who, name),
      teams: await teams(who, name),
      slackAgent: await agentOfChannel('slack', SLACK.teamId, SLACK.channelId),
      teamsAgent: await agentOfChannel('teams', TEAMS.tenantId, TEAMS.conversationId),
    });
    try {
      const hidden = await commandAs('WRITER', 'editor');
      expect(hidden).toEqual({
        slack: '"editor" is not a declared agent in this Kortix workspace\'s manifest. Run `/kortix agents` to pick one.',
        teams: "`editor` isn't a declared agent in this Kortix workspace. Try /agents.",
        slackAgent: null,
        teamsAgent: null,
      });
      expect(hidden).toEqual(JSON.parse(JSON.stringify(await commandAs('WRITER', 'nobody')).replaceAll('nobody', 'editor')));
      expect(await commandAs('OWNER', 'editor')).toEqual({
        slack: 'Agent for this channel set to *editor*. New sessions will use it.',
        teams: 'Agent set to editor. New sessions will use it.',
        slackAgent: 'editor',
        teamsAgent: 'editor',
      });
    } finally {
      replies.mockRestore();
    }
  });

  test('the Telegram /agent command: an agent no grant row names is set; one a person grant reserves gets the answer for an unknown name, and nothing is written; a grant to the whole project opens it again', async () => {
    const agent = async (name: string) => {
      const replies: CommandReply[] = [];
      const ctx = {
        target: { platform: 'telegram' as const, projectId: w.projectId, workspaceId: TELEGRAM.botId, threadId: TELEGRAM.chatId, messageId: '1' },
        project: { projectId: w.projectId, accountId: w.accountId, name: 'agent-skill-scope-by-name', metadata: {} },
        settings: { platform: 'telegram', teamId: TELEGRAM.botId, channelId: TELEGRAM.chatId },
        label: { name: 'Synthetic group', type: 'group' },
        createClaim: `telegram:create:${TELEGRAM.botId}:${TELEGRAM.chatId}`,
      };
      await runChannelCommand(ctx, { name: 'agent', arg: name }, async (reply) => {
        replies.push(reply);
      });
      return replies.map((reply) => (reply.kind === 'notice' ? reply.text : reply.kind));
    };
    const SET = ['Agent for this chat set to editor. Your next message starts a session with it.'];
    // The chat's sessions run as the account owner, so an agent no grant row names stays a pick, closed to the member tier or not.
    expect(await agent('editor')).toEqual(SET);
    expect(await agentOfChannel('telegram', TELEGRAM.botId, TELEGRAM.chatId)).toBe('editor');
    expect(await agent('default')).toEqual(['Agent for this chat reset to the workspace default.']);
    expect(await agentOfChannel('telegram', TELEGRAM.botId, TELEGRAM.chatId)).toBeNull();

    // A grant to one person reserves `editor`: the chat gets the answer for an unknown name.
    const person = await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'editor', principalType: 'member', principalId: w.users.MANAGER, grantedBy: w.users.OWNER });
    clearAuthorizeCaches();
    try {
      expect(await agent('editor')).toEqual(['editor is not an agent this chat can use. Send /agent to see them.']);
      expect(await agent('nobody')).toEqual(['nobody is not an agent this chat can use. Send /agent to see them.']);
      expect(await agentOfChannel('telegram', TELEGRAM.botId, TELEGRAM.chatId)).toBeNull();

      // A grant to the whole project names everyone, next to the person grant.
      const everyone = await assignRole(SYSTEM_ACTOR, w.accountId, {
        principal: { type: 'project', id: w.projectId },
        roleKey: 'agent-user',
        scope: { type: 'project', id: w.projectId },
        object: { type: 'agent', id: 'editor' },
        grantedBy: w.users.OWNER,
      });
      clearAuthorizeCaches();
      try {
        expect(await agent('editor')).toEqual(SET);
        expect(await agentOfChannel('telegram', TELEGRAM.botId, TELEGRAM.chatId)).toBe('editor');
      } finally {
        await revokeAssignment(SYSTEM_ACTOR, w.accountId, everyone.assignmentId);
      }
    } finally {
      await deleteResourceGrant(person.grantId, w.projectId, w.accountId);
      clearAuthorizeCaches();
    }
  });
});
