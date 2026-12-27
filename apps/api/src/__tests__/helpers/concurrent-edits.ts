/**
 * Fixtures of the concurrent edit suites (`integration-concurrent-edits-*.test.ts`,
 * the matrix in `.agents/skills/learnings/work/config-volume/concurrent-edits.md`),
 * on a workspace of `repo-sync.ts`:
 * - the writers: the account owner signed in with a personal token; agent
 *   sessions minted as the session mint writes them (a grant, the agent's
 *   service account with the role the `path_access` switch gives it, the
 *   session's box row); a person on GitHub who pulls, then pushes. The
 *   Kortix-side writers call the real app over HTTP;
 * - the config world: a config in the layout the `path_access` switch writes
 *   (one file per agent, the prompt inline), in one of the two worlds an
 *   agent saves in, and the reads and saves the config suites assert on.
 * Synthetic names and `@example.test` addresses only.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, setSystemTime } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { AgentGrant } from '@kortix/db';
import { accountMembers, platformUserRoles, projectSessions, sessionSandboxes } from '@kortix/db';
import { app } from '../../index';
import { tokenCredential } from '../../iam/actor';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { createAccountToken } from '../../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { agentDefaultLikeTheSwitch } from './agent-default-like-the-switch';
import { allowAgentsToConfigureOthers, KORTIX_AGENTS_RULE_ENTRY } from './agent-boundary-rule';
import { browserSession } from './browser-session';
import { insertIntoView } from './compat-views';
import type { Fixture } from './config-import';
import { ageConfigHistory, branchFiles, configFiles, settle, syncedWorkspace, type SyncedWorkspace } from './repo-sync';

// ─── Writers ────────────────────────────────────────────────────────────────

export interface Writer {
  token: string;
}

export interface AgentWriter extends Writer {
  sessionId: string;
  agent: string;
}

/** The owner of `ws`'s account, signed in with a personal token. Also lets agents configure other agents (the Kortix connector rule): these suites test races, not that boundary. */
export async function ownerOf(ws: SyncedWorkspace): Promise<Writer & { userId: string }> {
  const userId = crypto.randomUUID();
  await db.execute(
    sql`insert into auth.users (id, email, instance_id, aud, role) values (${userId}::uuid, ${`edits-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: ws.accountId, accountRole: 'owner' });
  await allowAgentsToConfigureOthers(ws.projectId, ws.accountId);
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: ws.accountId, userId, name: 'synthetic-concurrent-edits' })).secretKey;
  return { userId, token };
}

/** A new governed session of `agent` on `ws`, started by `launcher`, whose grant holds `permissions`. */
export async function agentSessionOf(ws: SyncedWorkspace, launcher: string, agent: string, permissions: string[]): Promise<AgentWriter> {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: ws.accountId, projectId: ws.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy: launcher });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ws.accountId, projectId: ws.projectId, status: 'active', externalId: `edits-${sessionId.slice(0, 8)}` });
  const grant: AgentGrant = { agent, permissions, connectors: [], env: [], apps: [] };
  const token = await createAccountToken({
    accountId: ws.accountId,
    userId: launcher,
    projectId: ws.projectId,
    sessionId,
    name: 'synthetic-concurrent-edits-session',
    agentGrant: grant,
    serviceAccountId: await agentDefaultLikeTheSwitch(await ensureAgentServiceAccount({ accountId: ws.accountId, projectId: ws.projectId, agentName: agent })),
  });
  // The credential an agent session's request carries: never the person's.
  const credential = await tokenCredential(token.tokenId, ws.accountId, sessionId);
  if (credential.kind !== 'agent_session') throw new Error(`the session token is a ${credential.kind} credential`);
  return { sessionId, agent, token: token.secretKey };
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

/** A request to the API as `writer`: the status, the JSON body (`{ text }` when it is not JSON) and the headers. */
export async function request(writer: Writer, method: string, path: string, body?: string | Record<string, unknown>, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${writer.token}`, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json, headers: res.headers };
}

/** The operator's switch of `feature` on `ws`, as a platform admin turns it in production (`PUT /v1/admin/api/projects/:id/features`). */
export async function operatorSwitch(ws: SyncedWorkspace, feature: string, enabled: boolean): Promise<Answer> {
  const operatorId = crypto.randomUUID();
  await db.insert(platformUserRoles).values({ accountId: operatorId, role: 'admin' });
  const operator = await browserSession(operatorId);
  try {
    return await request(operator, 'PUT', `/v1/admin/api/projects/${ws.projectId}/features`, { feature, enabled });
  } finally {
    await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, operatorId));
    await operator.dispose();
  }
}

/** A person on GitHub pulls the default branch, then pushes `files` (null deletes), as from a laptop. Returns the new commit. */
export async function pullAndPush(repo: Fixture, files: Record<string, string | null>): Promise<string> {
  const seed = join(repo.root, 'seed');
  execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { cwd: seed });
  execFileSync('git', ['reset', '--quiet', '--hard', 'origin/main'], { cwd: seed });
  return repo.push(files);
}

// ─── The config world ───────────────────────────────────────────────────────

export const HOUR = 3_600_000;
const READS = ['project.read', 'project.file.read', 'project.gitops.read'];
/** Saves agent config on its own in both worlds. */
export const SAVES = [...READS, 'project.file.write', 'project.agent.write', 'project.config.automerge'];
/** Proposes only: no `project.config.automerge` (auto-merge world), no write level on `/Config/agents` (Drive-style world). */
export const PROPOSES = [...READS, 'project.file.write'];

const prompt = (name: string) => `You are ${name}.`;
const agentFile = (name: string, permissions: string[]) =>
  `agents:\n  ${name}:\n    prompt: |\n      ${prompt(name)}\n    tools: "*"\n    kortix_permissions: [${permissions.join(', ')}]\n    connectors: []\n    secrets: []\n`;
const CONFIG = {
  'kortix.yaml': `default_agent: saver\nimports:\n  - agents/\nconnectors:\n${KORTIX_AGENTS_RULE_ENTRY}\n`,
  'agents/saver.yaml': agentFile('saver', SAVES),
  'agents/helper.yaml': agentFile('helper', SAVES),
  'agents/drafter.yaml': agentFile('drafter', PROPOSES),
  'README.md': '# Synthetic\n',
};
/** The file the cells contest: the saver's own config. A second agent edits `OTHER` where the files differ. */
export const FILE = 'agents/saver.yaml';
export const OTHER = 'agents/helper.yaml';

/**
 * The two worlds an agent saves config in:
 * - auto-merge: `change_request_automerge` on, `path_access` off; an agent
 *   with `project.config.automerge` saves, one without it is held;
 * - Drive-style: `path_access` turned on by the operator's switch, as in
 *   production (it seeds each agent's levels from its `kortix_permissions`);
 *   the path level alone decides (`configHoldRule`), so an agent without
 *   write on `/Config/agents` is held.
 */
export const WORLDS: Array<{ world: string; pathAccess: boolean }> = [
  { world: 'auto-merge (path_access off)', pathAccess: false },
  { world: 'Drive-style (path_access on)', pathAccess: true },
];

export interface ConfigWorld {
  ws: SyncedWorkspace;
  owner: Writer;
  /** The text of each config file once the setup settled. */
  setup: Record<string, string>;
  agent(name: string, permissions: string[]): Promise<AgentWriter>;
}

/**
 * A workspace in the config layout, `path_access` on through the switch or
 * off, the setup history a day old. `sync`: GitHub sync on, both sides
 * settled; else no sync link (a suite with no GitHub writer).
 */
export async function configWorld(pathAccess: boolean, sync = true): Promise<ConfigWorld> {
  const ws = await syncedWorkspace(CONFIG, { flags: { change_request_automerge: true }, enabled: sync });
  if (sync) await settle();
  const owner = await ownerOf(ws);
  if (pathAccess) expect(await operatorSwitch(ws, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
  if (sync) await settle();
  // The switch's own version is setup too: a backdated edit must still read as newer than it.
  await ageConfigHistory(ws.projectId);
  const setup = await configFiles(ws.projectId);
  if (sync) expect(branchFiles(ws.repo)[FILE]).toBe(setup[FILE]);
  expect(setup[FILE]).toContain(prompt('saver'));
  return { ws, owner, setup, agent: (name, permissions) => agentSessionOf(ws, owner.userId, name, permissions) };
}

/** `path`'s setup text with its agent's prompt line replaced by `text`. */
export const promptAs = (w: ConfigWorld, text: string, path = FILE) => w.setup[path]!.replace(prompt(path === FILE ? 'saver' : 'helper'), text);

export const configPath = (ws: SyncedWorkspace, rest: string) => `/v1/workspaces/${ws.projectId}/config${rest}`;
export const changeRequestPath = (ws: SyncedWorkspace, rest: string) => `/v1/projects/${ws.projectId}/change-requests${rest}`;
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The newest version, as the writer reads it. */
export async function headAs(w: ConfigWorld, writer: Writer): Promise<string> {
  const listed = await request(writer, 'GET', configPath(w.ws, '/versions?limit=1'));
  expect(listed.status).toBe(200);
  return (listed.body.versions as Array<{ id: string }>)[0]!.id;
}

/**
 * `writer` saves `files` whole on `base` (`POST /config/changes`). GitHub sync
 * dates a Kortix version by the time the API saved it: `shiftMs` moves the
 * system clock for this request only.
 */
export async function saveAs(w: ConfigWorld, writer: Writer, base: string, files: Record<string, string>, shiftMs = 0): Promise<Answer> {
  if (shiftMs) setSystemTime(new Date(Date.now() + shiftMs));
  try {
    return await request(writer, 'POST', configPath(w.ws, '/changes'), {
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      removes: [],
      base,
      message: 'synthetic: an agent edits its config',
    });
  } finally {
    setSystemTime();
  }
}

/** The sha256 of `path` at version `id`, as the owner reads it: proof that the version stayed in history. */
export async function shaAtVersion(w: ConfigWorld, id: string, path: string): Promise<string | null> {
  const read = await request(w.owner, 'GET', configPath(w.ws, `/versions/${id}/files?limit=100`));
  expect(read.status).toBe(200);
  return (read.body.files as Array<{ path: string; sha256: string | null }>).find((f) => f.path === path)?.sha256 ?? null;
}
