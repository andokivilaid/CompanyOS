import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accountSecretGrants, accountSecretResources, projectSessions, serviceAccounts, sessionProviderSecretPools, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { createInternalGatewayRoutes } from '../llm-gateway/internal-routes';
import { isModelServableForAccount } from '../llm-gateway/resolution/default-model';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { encryptAccountSecret } from '../secrets/account-resource';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const internalToken = 'synthetic-internal-gateway-token-for-db-test';
const owner = crypto.randomUUID();
const model = 'codex/gpt-6.2-sol';
let workspace: SeededProject;
let otherWorkspace: SeededProject;
let agentId: string;
let sessionId: string;
let token: string;
let sharedId: string;
let privateId: string;
let otherWorkspaceId: string;
let app: ReturnType<typeof createInternalGatewayRoutes>;

async function login(projectId: string, label: string, accessMode: 'project' | 'members', active = true) {
  const [row] = await db.insert(accountSecretResources).values({
    accountId: workspace.account_id, projectId, label, accessMode, active,
    consumer: 'llm_gateway', strategy: 'runtime', providerId: 'codex', name: 'CODEX_AUTH_JSON',
    valueEnc: encryptAccountSecret(workspace.account_id, JSON.stringify({ openai: { access: `${label}-token` } })),
    createdBy: owner,
  }).returning({ id: accountSecretResources.secretId });
  return row!.id;
}

beforeAll(async () => {
  workspace = await seedProject('unattended-gateway');
  otherWorkspace = await seedProject('unattended-gateway-neighbor', { accountId: workspace.account_id });
  const accountId = workspace.account_id;
  const projectId = workspace.project_id;
  await insertIntoView(db, accountMembers, [{ accountId, userId: owner, accountRole: 'owner', isSuperAdmin: false }]);
  sessionId = await seedSession(workspace, owner);
  await db.update(projectSessions).set({ origin: 'trigger' }).where(eq(projectSessions.sessionId, sessionId));
  agentId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'scheduled-agent' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active' });
  token = (await createAccountToken({ accountId, projectId, userId: agentId, serviceAccountId: agentId,
    sessionId, onBehalfOfUserId: null, name: 'synthetic-trigger-token' })).secretKey;
  sharedId = await login(projectId, 'shared', 'project');
  privateId = await login(projectId, 'member-only', 'members');
  otherWorkspaceId = await login(otherWorkspace.project_id, 'neighbor', 'project');
  await login(projectId, 'inactive', 'project', false);
  await db.insert(accountSecretGrants).values({ accountId, secretId: privateId, userId: owner, grantedBy: owner });

  const previous = process.env.GATEWAY_INTERNAL_TOKEN;
  process.env.GATEWAY_INTERNAL_TOKEN = internalToken;
  try { app = createInternalGatewayRoutes(); }
  finally {
    if (previous === undefined) delete process.env.GATEWAY_INTERNAL_TOKEN;
    else process.env.GATEWAY_INTERNAL_TOKEN = previous;
  }
});

afterAll(async () => {
  if (sessionId) await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
  await removeSeeded([otherWorkspace, workspace].filter(Boolean));
});

async function post(path: string, body: unknown) {
  const response = await app.request(path, { method: 'POST',
    headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function resolveWithToken() {
  const { principal } = await post('/authenticate', { token });
  expect(principal).toMatchObject({ userId: agentId, sessionId, personalUserId: null });
  return post('/resolve-upstream', { principal, model });
}

test('an unattended session resolves only the workspace-shared Codex login', async () => {
  const { candidates, resolutionError } = await resolveWithToken();
  expect(resolutionError).toBeUndefined();
  expect(candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId)).toEqual([sharedId]);
});

test('a selected pool still excludes member-only and neighboring workspace credentials', async () => {
  await db.insert(sessionProviderSecretPools).values({ sessionId, providerId: 'codex',
    secretIds: [privateId, otherWorkspaceId, sharedId] });
  try {
    const { candidates, resolutionError } = await resolveWithToken();
    expect(resolutionError).toBeUndefined();
    expect(candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId)).toEqual([sharedId]);
  } finally {
    await db.delete(sessionProviderSecretPools).where(eq(sessionProviderSecretPools.sessionId, sessionId));
  }
});

test('a workspace key that names an agent but has no session cannot use the shared login', async () => {
  const { secretKey } = await createAccountToken({ accountId: workspace.account_id, projectId: workspace.project_id,
    userId: agentId, serviceAccountId: agentId, name: 'synthetic-workspace-key' });
  const { principal } = await post('/authenticate', { token: secretKey });
  expect(principal).toMatchObject({ userId: agentId });
  expect(principal.sessionId).toBeUndefined();
  expect(await post('/resolve-upstream', { principal, model })).toMatchObject({
    candidates: [], resolutionError: { code: 'provider_not_connected' },
  });
});

test('a disabled agent cannot resolve the shared login', async () => {
  await db.update(serviceAccounts).set({ status: 'disabled' }).where(eq(serviceAccounts.serviceAccountId, agentId));
  try {
    const result = await resolveWithToken();
    expect(result).toMatchObject({ candidates: [], resolutionError: { code: 'provider_not_connected' } });
  } finally {
    await db.update(serviceAccounts).set({ status: 'active' }).where(eq(serviceAccounts.serviceAccountId, agentId));
  }
});

/**
 * A session that creates a child session (the factory's merge gate starting a
 * Codex reviewer) is asked at create time whether the child may run the model.
 * The probe has no child session yet: the caller's live session is what proves
 * the service account acts as its own agent.
 */
function probeChildModel(callerSessionId?: string) {
  return isModelServableForAccount({
    userId: agentId, accountId: workspace.account_id, projectId: workspace.project_id,
    freeModelsOnly: false, model: `kortix/${model}`, personalUserId: null,
    ...(callerSessionId ? { callerSessionId } : {}),
  });
}

test('a child session started by an unattended session may run the workspace-shared Codex model', async () => {
  expect(await probeChildModel(sessionId)).toBe(true);
});

test('without a calling session the agent identity alone reaches no shared Codex login', async () => {
  expect(await probeChildModel()).toBe(false);
});

test('a calling session the agent holds no token for does not vouch for it', async () => {
  const stranger = await seedSession(workspace, owner);
  await db.insert(sessionSandboxes).values({ sandboxId: stranger, sessionId: stranger,
    accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
  try {
    expect(await probeChildModel(stranger)).toBe(false);
  } finally {
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, stranger));
  }
});

test('a calling session whose sandbox stopped does not vouch for the agent', async () => {
  await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, sessionId));
  try {
    expect(await probeChildModel(sessionId)).toBe(false);
  } finally {
    await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sessionId, sessionId));
  }
});

/**
 * 2026-12-19: OpenAI refused every model on one shared ChatGPT account (its
 * plan had ended). It never reported usage, so it ranked as the emptiest
 * account and every new session started on it.
 */
test('a shared account that refuses the model goes last, shows the reason, and is cleared by its next answer', async () => {
  const REFUSAL = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
  const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');
  const healthyId = await login(workspace.project_id, 'healthy', 'project');
  const window = (used: number) => ({ windows: [{ id: 'weekly', window_minutes: 10080, used_percent: used,
    resets_at: new Date(Date.now() + 86_400_000).toISOString() }], limited: false, observed_at: new Date().toISOString(), source: 'response' as const });
  await db.update(accountSecretResources).set({ usage: window(45) }).where(eq(accountSecretResources.secretId, healthyId));
  const order = async () => (await resolveWithToken()).candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId);
  const state = async () => (await db.select({ status: accountSecretResources.verifyStatus, message: accountSecretResources.verifyMessage })
    .from(accountSecretResources).where(eq(accountSecretResources.secretId, sharedId)))[0];
  const refuse = (failedKeySha256: string) => post('/codex-model-refused', {
    principal: { accountId: workspace.account_id }, secretId: sharedId, failedKeySha256, message: REFUSAL });
  try {
    expect(await order()).toEqual([sharedId, healthyId]);

    // Only the login OpenAI refused is marked: a reconnect since then wins.
    expect(await refuse(digest('an-older-token'))).toEqual({ ok: true, marked: false });
    expect(await refuse(digest('shared-token'))).toEqual({ ok: true, marked: true });
    expect(await state()).toEqual({ status: 'model_refused', message: REFUSAL });

    // Last, not gone: the session that was pinned to it moves to the healthy one.
    expect(await order()).toEqual([healthyId, sharedId]);

    // Its next served answer clears the reason.
    await post('/pool-usage', { principal: { accountId: workspace.account_id }, secretId: sharedId, usage: { ...window(3), observed_at: new Date(Date.now() + 1000).toISOString() } });
    expect(await state()).toEqual({ status: null, message: null });
  } finally {
    await db.update(accountSecretResources).set({ verifyStatus: null, verifyMessage: null, verifiedAt: null, usage: null }).where(eq(accountSecretResources.secretId, sharedId));
    await db.delete(accountSecretResources).where(eq(accountSecretResources.secretId, healthyId));
  }
});

test("a person's own account that refuses the model yields to the shared one, and serves alone when none is shared", async () => {
  const own = await login(workspace.project_id, 'own', 'members');
  await db.insert(accountSecretGrants).values({ accountId: workspace.account_id, secretId: own, userId: owner, grantedBy: owner });
  const principal = { accountId: workspace.account_id, projectId: workspace.project_id, userId: owner, personalUserId: owner, freeModelsOnly: false };
  const order = async () => (await post('/resolve-upstream', { principal, model })).candidates.map((candidate: { poolSecretId: string }) => candidate.poolSecretId);
  try {
    // `privateId` is the owner's older account: the newest one that serves is the default.
    expect(await order()).toEqual([own]);
    await db.update(accountSecretResources).set({ verifyStatus: 'model_refused', verifyMessage: 'refused', verifiedAt: new Date() }).where(eq(accountSecretResources.secretId, own));
    expect(await order()).toEqual([privateId]);
    await db.update(accountSecretResources).set({ verifyStatus: 'model_refused', verifyMessage: 'refused', verifiedAt: new Date() }).where(eq(accountSecretResources.secretId, privateId));
    expect((await order())[0]).toBe(sharedId);
    await db.update(accountSecretResources).set({ active: false }).where(eq(accountSecretResources.secretId, sharedId));
    expect(await order()).toContain(own);
  } finally {
    await db.update(accountSecretResources).set({ active: true }).where(eq(accountSecretResources.secretId, sharedId));
    await db.update(accountSecretResources).set({ verifyStatus: null, verifyMessage: null, verifiedAt: null }).where(eq(accountSecretResources.secretId, privateId));
    await db.delete(accountSecretResources).where(eq(accountSecretResources.secretId, own));
  }
});
