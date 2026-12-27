/**
 * Integration test (real PostgreSQL): channel delivery health.
 *
 * A channel message whose session never starts is no longer silent. The
 * lifecycle drain dead-letters a channel's create, the channel's health row
 * opens a failure streak, and the workspace's managers get one
 * `channel_failed` row; more failures in the streak alert nobody again. The
 * next message that reaches its session closes the streak and sends one
 * `channel_recovered`. Session creation is replaced by the refusal a real
 * agent grant gives (no git, model or sandbox step runs); the senders are
 * captured through the notifier seam; every query is real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, chatDeliveryHealth, connectors, notifications, projectMembers, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const realSessions = await import('../projects/lib/sessions');
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  // The refusal an inbox bound to an agent without the email grant got before
  // the create exempted its own channel: a permanent 403.
  createProjectSession: async () => ({
    error: { status: 403, body: { error: 'Agent "mail-dispatcher" is not granted connector "email"', code: 'CONNECTOR_NOT_ASSIGNED' } },
  }),
}));

const { drainSessionLifecycleQueue } = await import('../projects/session-lifecycle');
const { routeChannelMessage, setChannelLifecycleForTest, resetChannelLifecycleForTest } = await import('../channels/core/conversation');
const {
  listChannelDeliveryHealthFor,
  recordChannelFailure,
  recordChannelSuccess,
  setChannelHealthNotifierForTest,
  settleChannelHealthAlerts,
} = await import('../channels/core/delivery-health');

const { insertEmailInboxAccount, loadEmailInboxAccountForInbox, normalizeSenderPolicy, reserveEmailInbox, revokeEmailInboxAccount } = await import('../channels/install-store');

const OWNER = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const INBOX = `inbox-${crypto.randomUUID()}`;

let project: SeededProject;
const emails: Array<{ userId: string; kind: string }> = [];

beforeAll(async () => {
  project = await seedProject('channel-delivery-health');
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: project.account_id, accountRole: 'owner' },
    { userId: MANAGER, accountId: project.account_id, accountRole: 'member' },
    { userId: MEMBER, accountId: project.account_id, accountRole: 'member' },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: project.account_id, projectId: project.project_id, userId: MANAGER, projectRole: 'manager' },
    { accountId: project.account_id, projectId: project.project_id, userId: MEMBER, projectRole: 'member' },
  ]);
  setChannelHealthNotifierForTest({
    pushEnabled: true,
    listDevices: async () => [],
    sendExpo: async () => undefined,
    sendWebPush: async () => ({ sent: 0 }),
    emailAvailable: () => true,
    sendEmailNow: async ({ userId, kind }) => {
      emails.push({ userId, kind });
      return 'sent';
    },
  });
});

afterAll(async () => {
  await settleChannelHealthAlerts();
  setChannelHealthNotifierForTest(null);
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, project.project_id));
  await removeSeeded([project]);
});

/** A create an email to `INBOX` queued, as the conversation core writes it. */
function emailCreate(threadId: string, sessionId?: string) {
  return {
    commandType: 'create_session',
    source: 'email',
    status: 'queued' as const,
    projectId: project.project_id,
    accountId: project.account_id,
    actorUserId: OWNER,
    ...(sessionId ? { sessionId } : {}),
    payload: {
      body: { agent_name: 'mail-dispatcher' },
      requestingPrincipalType: 'human',
      visibility: 'project',
      metadata: { source: 'email' },
      postCreate: [{ type: 'bind_chat_thread', platform: 'email', workspaceId: INBOX, threadId }],
    },
    availableAt: new Date(Date.now() - 1_000),
  };
}

async function health() {
  const [row] = await db
    .select()
    .from(chatDeliveryHealth)
    .where(and(eq(chatDeliveryHealth.projectId, project.project_id), eq(chatDeliveryHealth.platformTeamId, INBOX)));
  return row;
}

async function alertRows() {
  return db
    .select({ userId: notifications.userId, kind: notifications.kind, title: notifications.title, body: notifications.body })
    .from(notifications)
    .where(and(eq(notifications.projectId, project.project_id), inArray(notifications.kind, ['channel_failed', 'channel_recovered'])));
}

function kindsByUser(rows: Array<{ userId: string; kind: string }>): string[] {
  return rows.map((row) => `${row.userId === OWNER ? 'owner' : row.userId === MANAGER ? 'manager' : 'member'}:${row.kind}`).sort();
}

describe('an email channel whose creates the lifecycle gives up on', () => {
  test("the first dead letter opens the inbox's failure streak and tells the managers once, by inbox row and email", async () => {
    await db.insert(sessionLifecycleCommands).values(emailCreate('thread-1'));
    await drainSessionLifecycleQueue({ workerId: 'channel-health-test', limit: 10 });
    await settleChannelHealthAlerts();

    const [command] = await db
      .select({ status: sessionLifecycleCommands.status, lastError: sessionLifecycleCommands.lastError })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.projectId, project.project_id));
    expect(command!.status).toBe('dead_lettered');
    const row = await health();
    expect(row!.failingSince).not.toBeNull();
    expect(row!.failureCount).toBe(1);
    expect(row!.lastFailureMessage).toContain('is not granted connector "email"');
    expect(row!.lastSuccessAt).toBeNull();

    const rows = await alertRows();
    // The account owner and the project manager manage it; a plain member does not hear.
    expect(kindsByUser(rows)).toEqual(['manager:channel_failed', 'owner:channel_failed']);
    expect(rows[0]!.title).toBe('Email');
    expect(rows[0]!.body).toContain('is not granted connector "email"');
    expect(emails.filter((e) => e.kind === 'channel_failed').map((e) => e.userId).sort()).toEqual([OWNER, MANAGER].sort());
  });

  test('more failures in the open streak count up and alert nobody again', async () => {
    await db.insert(sessionLifecycleCommands).values(emailCreate('thread-2'));
    await drainSessionLifecycleQueue({ workerId: 'channel-health-test', limit: 10 });
    await settleChannelHealthAlerts();

    expect((await health())!.failureCount).toBe(2);
    expect(kindsByUser(await alertRows())).toEqual(['manager:channel_failed', 'owner:channel_failed']);
  });

  test('the next create that reaches its session closes the streak and tells the managers once it works again', async () => {
    // The create already made its session (an earlier attempt): the drain finishes it.
    const sessionId = await seedSession(project, OWNER);
    await db.insert(sessionLifecycleCommands).values(emailCreate('thread-3', sessionId));
    await drainSessionLifecycleQueue({ workerId: 'channel-health-test', limit: 10 });
    await settleChannelHealthAlerts();

    const row = await health();
    expect(row).toMatchObject({ failingSince: null, failureCount: 0 });
    expect(row!.lastSuccessAt).not.toBeNull();
    // The last failure stays readable after the recovery.
    expect(row!.lastFailureMessage).toContain('is not granted connector "email"');
    expect(kindsByUser(await alertRows())).toEqual([
      'manager:channel_failed',
      'manager:channel_recovered',
      'owner:channel_failed',
      'owner:channel_recovered',
    ]);
    // A repeat of the recovery sends nothing.
    expect(await recordChannelSuccess({ projectId: project.project_id, platform: 'email', workspaceId: INBOX })).toBe(false);
  });

  test('a new streak after the recovery alerts again', async () => {
    expect(await recordChannelFailure({ projectId: project.project_id, platform: 'email', workspaceId: INBOX, message: 'no model' })).toBe(true);
    expect(await recordChannelFailure({ projectId: project.project_id, platform: 'email', workspaceId: INBOX, message: 'no model' })).toBe(false);
    await settleChannelHealthAlerts();
    expect((await alertRows()).filter((row) => row.kind === 'channel_failed')).toHaveLength(4);
  });

  test('a source that is not a channel platform records nothing', async () => {
    expect(await recordChannelFailure({ projectId: project.project_id, platform: 'api', workspaceId: INBOX, message: 'x' })).toBe(false);
    expect(await recordChannelSuccess({ projectId: project.project_id, platform: 'trigger:cron', workspaceId: INBOX })).toBe(false);
  });
});

describe('the health list', () => {
  test("lists a chat channel's outcome to a reader, keyed by platform and install id", async () => {
    await recordChannelFailure({ projectId: project.project_id, platform: 'slack', workspaceId: 'T-synthetic', message: 'no model' });
    await settleChannelHealthAlerts();
    const entries = await listChannelDeliveryHealthFor(project.project_id, MEMBER);
    const slack = entries.find((entry) => entry.platform === 'slack');
    expect(slack).toEqual(expect.objectContaining({ workspace_id: 'T-synthetic', failure_count: 1, last_failure_message: 'no model' }));
    expect(slack!.failing_since).toEqual(expect.any(String));
  });

  test('lists an email entry only for an inbox that exists now', async () => {
    // `INBOX` has health rows but no inbox account in this workspace.
    expect((await listChannelDeliveryHealthFor(project.project_id, OWNER)).some((entry) => entry.workspace_id === INBOX)).toBe(false);
  });
});

describe('a private ("only me") inbox', () => {
  const PRIVATE_INBOX = `inbox-private-${crypto.randomUUID()}`;

  beforeAll(async () => {
    const connectorId = crypto.randomUUID();
    await db.insert(connectors).values({
      connectorId,
      accountId: project.account_id,
      projectId: project.project_id,
      slug: 'kortix_email',
      name: 'Email',
      providerType: 'channel',
      config: { platform: 'email' },
    });
    await reserveEmailInbox({ projectId: project.project_id, inboxId: PRIVATE_INBOX, email: 'mine@example.test', agentName: null });
    await insertEmailInboxAccount({
      accountId: project.account_id,
      projectId: project.project_id,
      connectorId,
      ownerType: 'member',
      ownerId: MEMBER,
      inboxId: PRIVATE_INBOX,
      email: 'mine@example.test',
      displayName: null,
      senderPolicy: normalizeSenderPolicy(null),
      agentName: null,
      managed: true,
      createdByKortix: true,
      webhookId: null,
      apiKey: null,
      webhookSecret: 'whsec_test',
      createdBy: MEMBER,
    });
    await recordChannelFailure({ projectId: project.project_id, platform: 'email', workspaceId: PRIVATE_INBOX, message: 'private failure' });
    await settleChannelHealthAlerts();
  });

  test('only its owner hears of its failure, under its address: the managers cannot see the inbox', async () => {
    const rows = (await alertRows()).filter((row) => row.body === 'private failure');
    expect(kindsByUser(rows)).toEqual(['member:channel_failed']);
    expect(rows[0]!.title).toBe('Email (mine@example.test)');
  });

  test('its health is listed to its owner and hidden from everyone else', async () => {
    const seenBy = async (userId: string) =>
      (await listChannelDeliveryHealthFor(project.project_id, userId)).some((entry) => entry.workspace_id === PRIVATE_INBOX);
    expect(await seenBy(MEMBER)).toBe(true);
    expect(await seenBy(MANAGER)).toBe(false);
  });

  test('once the inbox is removed, its health is listed to nobody, its owner included', async () => {
    const inbox = await loadEmailInboxAccountForInbox(project.project_id, PRIVATE_INBOX);
    await revokeEmailInboxAccount(inbox!);
    const seenBy = async (userId: string) =>
      (await listChannelDeliveryHealthFor(project.project_id, userId)).some((entry) => entry.workspace_id === PRIVATE_INBOX);
    expect(await seenBy(MEMBER)).toBe(false);
    expect(await seenBy(OWNER)).toBe(false);
  });
});

describe('a message the conversation core gives up on before the lifecycle sees it', () => {
  const BOT = `bot-${crypto.randomUUID()}`;
  const notices: string[] = [];
  const port = { notify: async (_t: unknown, notice: { kind: string }) => { notices.push(notice.kind); } };

  function message(threadId: string) {
    return {
      target: { platform: 'telegram' as const, workspaceId: BOT, threadId, projectId: project.project_id, messageId: '1' },
      keys: { followUp: `t:${threadId}`, create: `t:create:${threadId}`, createClaim: `t:claim:${threadId}` },
      followUp: { platform: 'telegram', sender: '@sam', where: 'direct message', text: 'hi', reply: 'kortix telegram reply', notes: [] } as never,
      plan: async () => ({
        project: { projectId: project.project_id, accountId: project.account_id, defaultBranch: 'main' } as never,
        visibility: 'project' as const,
        body: { agent_name: 'default' },
        prompt: { platform: 'telegram', sender: '@sam', where: 'direct message', text: 'hi', reply: 'kortix telegram reply', notes: [] } as never,
      }),
    };
  }

  async function botHealth() {
    const [row] = await db
      .select()
      .from(chatDeliveryHealth)
      .where(and(eq(chatDeliveryHealth.projectId, project.project_id), eq(chatDeliveryHealth.platformTeamId, BOT)));
    return row;
  }

  test('a workspace with no one to run the session as records the failure', async () => {
    setChannelLifecycleForTest({ createCommandStatus: async () => null, resolveProjectAutomationActor: async () => null });
    try {
      await routeChannelMessage(port as never, message('no-actor') as never, { finalAttempt: true });
    } finally {
      resetChannelLifecycleForTest();
    }
    await settleChannelHealthAlerts();
    expect(await botHealth()).toMatchObject({ failureCount: 1, lastFailureCode: 'no_automation_actor' });
  });

  test('a create that throws records the failure only on the last attempt', async () => {
    setChannelLifecycleForTest({
      createCommandStatus: async () => null,
      resolveProjectAutomationActor: async () => OWNER,
      createSession: (async () => {
        throw new Error('the sandbox provider is down');
      }) as never,
    });
    try {
      await expect(routeChannelMessage(port as never, message('throws-1') as never, { finalAttempt: false })).rejects.toThrow('down');
      expect((await botHealth())!.failureCount).toBe(1);
      await expect(routeChannelMessage(port as never, message('throws-2') as never, { finalAttempt: true })).rejects.toThrow('down');
    } finally {
      resetChannelLifecycleForTest();
    }
    const row = await botHealth();
    expect(row).toMatchObject({ failureCount: 2, lastFailureCode: 'session_create_error' });
    expect(row!.lastFailureMessage).toContain('the sandbox provider is down');
  });
});
