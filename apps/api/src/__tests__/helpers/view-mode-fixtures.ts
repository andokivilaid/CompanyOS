/**
 * The fixtures of the view-mode suites of agent sessions (Drive-style Access
 * Plan A4.6 and A4.7, owner decision M1): a workspace served from its config
 * volume with `path_access` on and seeded, the `worker` agent's config
 * grants, its sessions' config pushes and reads, and a version another
 * writer lands. Synthetic names and `@example.test` addresses only.
 *
 * The suite imports `./config-volume-write-refusal` first (it loads the app),
 * installs the Platinum fake, and passes it and its held change fixtures here.
 */
import { eq } from 'drizzle-orm';
import { configVolumes, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { app } from '../../index';
import { call, type Workspace } from './config-volume-write-refusal';
import type { FakePlatinum } from './fake-config-volume';
import type { heldChangeFixtures } from './held-change-fixtures';
import { storeGrant } from './path-access-fixtures';

/** The session metadata session create stores in view mode (M1). */
export const VIEW_SESSION = { repository_access: false, repository_access_view: true };
/** The agent's list: every config action, and the git read (view mode refuses git whatever the list holds). */
export const LIST = ['project.file.read', 'project.file.write', 'project.agent.write', 'project.config.automerge', 'project.gitops.read'];

/** An agent file that declares agent `name`; `extra`: more lines of its block, each indented 4 spaces. */
export const agentFile = (name: string, ...extra: string[]) =>
  [`agents:`, `  ${name}:`, '    description: Synthetic.', '    tools: "*"', '    kortix_permissions: []', '    connectors: []', '    secrets: []', ...extra.map((line) => `    ${line}`), ''].join('\n');

/** The config of every view-mode workspace: the root imports the agent folder; `worker` and `b` each in their file. */
export const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\nproject:\n  name: Synthetic\n',
  'agents/worker.yaml': agentFile('worker'),
  'agents/b.yaml': agentFile('b'),
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
  'workflows/daily.md': '# Daily\n',
};
/** Workspace content on the volume: no config path. */
export const CONTENT: Record<string, string> = { 'memory/notes.md': '# Synthetic notes\n' };

/** The answer of a repository request view mode refuses to a session (M1). */
export const GIT_NEEDS_MANAGE = [403, 'session_repository_access_denied', 'git_needs_manage'];

export function viewModeFixtures(fake: FakePlatinum, fx: ReturnType<typeof heldChangeFixtures>) {
  /**
   * A workspace served from its config volume, automerge on; `view`: `path_access` on and seeded (view mode). The
   * `worker` agent holds by config grants: write on `/Config/agents/b.yaml`, read on `/Config/skills`, and read on each of `reads`.
   * `files`: the config and the volume's other files, in place of {@link CONFIG} and {@link CONTENT}.
   */
  async function workspace(view: boolean, opts: { reads?: string[]; files?: Record<string, string> } = {}): Promise<Workspace> {
    const files = opts.files ?? { ...CONFIG, ...CONTENT };
    const w = await fx.workspace('on', { main: files, volume: files });
    const experimental = { config_volume: true, change_request_automerge: true, ...(view ? { path_access: true } : {}) };
    const seed = view ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
    await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
    await storeGrant(w, 'config', '/Config/skills', worker, 'read');
    for (const top of opts.reads ?? []) await storeGrant(w, 'config', top, worker, 'read');
    return w;
  }

  /** Land `files` as another writer (a sandbox, the import) saves them: a new version, and the workspace's head moved to it. */
  async function landed(w: Workspace, files: Record<string, string>): Promise<string> {
    const id = fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, files);
    await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
    return id;
  }

  /** `kortix config push` of one file as `token`, on the head. */
  const push = (w: Workspace, token: string, path: string, content: string) =>
    call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a change', files: [{ path, content }], removes: [] });

  /** A GET of `path` under the project as `token`: status and the JSON body (`{}` for another body). */
  async function get(w: Workspace, token: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.request(`/v1/projects/${w.projectId}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = (res.headers.get('content-type') ?? '').includes('json') ? ((await res.json()) as Record<string, unknown>) : {};
    return { status: res.status, body };
  }

  /** The answer of a refused repository request: status, code, reason. */
  async function refusal(w: Workspace, token: string, path: string) {
    const { status, body } = await get(w, token, path);
    return [status, body.code, body.reason];
  }

  return { workspace, landed, push, get, refusal };
}
