/**
 * The world of the Drive-style seed suites (Drive-style Access Plan A2.3):
 * a split config served from its config volume, `change_request_automerge`
 * on, three agents whose lists span the seed's levels, and the operator who
 * turns `path_access` on (`PUT /v1/admin/api/projects/:id/features`).
 *
 * - `writer`: every config write action and `project.config.automerge`;
 * - `drafter`: `project.skill.write` and `project.file.write`, no automerge
 *   (its changes are held today, T3);
 * - `reader`: `project.read` only.
 *
 * Every other agent (`<agent>-edit`, `<agent>-rm`) has the Off list. Every
 * fixture is synthetic.
 */
import { expect, spyOn } from 'bun:test';
import type { ResourceCollection } from '@kortix/manifest-schema';
import type { Workspace } from './config-volume-write-refusal';

const { call } = await import('./config-volume-write-refusal');
const { fakePlatinum } = await import('./fake-config-volume');
const { heldChangeFixtures } = await import('./held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./agent-boundary-rule');
const { resourceFilePath, resourceImportEntry } = await import('@kortix/manifest-schema');
const { browserSession } = await import('./browser-session');
const { and, eq, sql } = await import('drizzle-orm');
const { changeRequests, platformUserRoles, projects } = await import('@kortix/db');
const { db } = await import('../../shared/db');
const { ensureAgentServiceAccount } = await import('../../repositories/service-accounts');
const { bindAgentDefaultRolesFor } = await import('../../iam/agent-default-role');
const { config } = await import('../../config');
const { app } = await import('../../index');
const { setNoticeBatchHoldForTests } = await import('../../projects/session-notice-batch');

export const AGENT = 'project.agent.write';
export const SKILL = 'project.skill.write';
export const FILE = 'project.file.write';
export const AUTOMERGE = 'project.config.automerge';
/** What an agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
export const READS = ['project.file.read', 'project.gitops.read'];

/** The three agents and their `kortix_permissions`. */
export const LISTS: Record<string, string[]> = {
  writer: [...READS, AGENT, SKILL, FILE, AUTOMERGE],
  drafter: [...READS, SKILL, FILE],
  reader: ['project.read'],
};

export const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

/** One agent file declaring `name` with `permissions`. */
export const agentFile = (name: string, permissions: string[], description = 'Synthetic.') =>
  `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: [${permissions.join(', ')}]\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: writer', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** The split config: the root imports `agents/`; one file per agent; one skill. */
export const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'skills/triage/SKILL.md': SKILL_MD };
for (const [name, list] of Object.entries(LISTS)) {
  CONFIG[`agents/${name}.yaml`] = agentFile(name, list);
  CONFIG[`agents/${name}-edit.yaml`] = agentFile(`${name}-edit`, [], 'Before.');
  CONFIG[`agents/${name}-rm.yaml`] = agentFile(`${name}-rm`, [], 'Removed next.');
}

/**
 * Decision AD91: `root` and the file that declares entry `id` of `key` in its
 * own file, the root importing it. `entryText` is the entry as it sits under
 * the collection key (`  - slug: x\n    …` for a list, `  x:\n    …` for a map).
 */
export function inOwnFile(root: string, key: ResourceCollection, id: string, entryText: string): Record<string, string> {
  const line = `  - ${resourceImportEntry('kortix.yaml', key, id)}\n`;
  return { 'kortix.yaml': root.includes(line) ? root : root.replace('  - agents/\n', `  - agents/\n${line}`), [resourceFilePath('kortix.yaml', key, id)]: `${key}:\n${entryText}` };
}

/** A change one agent sends. */
export type Change = (w: Workspace, agent: string) => { files: Array<{ path: string; content: string }>; removes: string[] };

export const CHANGES: Record<string, Change> = {
  'new-agent': (_w, a) => ({ files: [{ path: `agents/${a}-new.yaml`, content: agentFile(`${a}-new`, [], 'New.') }], removes: [] }),
  'edit-agent': (_w, a) => ({ files: [{ path: `agents/${a}-edit.yaml`, content: agentFile(`${a}-edit`, [], `Edited by ${a}.`) }], removes: [] }),
  'remove-agent': (_w, a) => ({ files: [], removes: [`agents/${a}-rm.yaml`] }),
  skill: (_w, a) => ({ files: [{ path: 'skills/triage/SKILL.md', content: `${SKILL_MD}\nA note by ${a}.\n` }], removes: [] }),
  workflow: (_w, a) => ({ files: [{ path: `workflows/${a}.md`, content: `# ${a}\n\nA synthetic workflow.\n` }], removes: [] }),
};

/** What a write answered: status, outcome, refusal code and action, and a held change's reason. */
export interface Answer {
  agent: string;
  change: string;
  status: number;
  outcome: unknown;
  code: unknown;
  action: unknown;
  reason: string | null;
}

/** Install the suite: the fake Platinum, the flags, a fake clock, the operator. */
export function pathAccessSeedWorld(prefix: string) {
  const fake = fakePlatinum();
  const fx = heldChangeFixtures(fake, { prefix });
  const OPERATOR = crypto.randomUUID();
  const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
  let operator: Awaited<ReturnType<typeof browserSession>> | undefined;
  let sleep: ReturnType<typeof spyOn> | undefined;

  async function setup(suite: string) {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${suite}`);
    fake.install();
    // The switch copies the repository's other files to `/Project`.
    fake.opensDrives = true;
    fake.storesDriveWrites = true;
    // The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
    sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
    process.env.KORTIX_LOCAL_DEV = '1';
    config.KORTIX_CONFIG_VOLUMES = '';
    config.KORTIX_PATH_ACCESS = '';
    setNoticeBatchHoldForTests(60_000);
    await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
    operator = await browserSession(OPERATOR);
  }

  async function teardown() {
    if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
    else process.env.KORTIX_LOCAL_DEV = saved.localDev;
    config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
    config.KORTIX_PATH_ACCESS = saved.pathAccess;
    await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
    await operator?.dispose();
    sleep?.mockRestore();
    fake.uninstall();
    fx.remove();
  }

  /** The operator's switch: the status and the JSON body. */
  async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
    const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${operator!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ feature, enabled }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  /**
   * A workspace with `CONFIG` on git and on its volume, automerge on, and
   * `path_access`: off; on with no seed (the platform default turns it on
   * without the switch, T12); seeded by the operator's switch, which also
   * stores the general access (A2.12: a person's rule is their general
   * access); or `seeded-live`: seeded before general access shipped (the
   * marker without `general`: a person's rule is the live role rule).
   */
  async function workspaceAt(state: 'off' | 'unseeded' | 'seeded' | 'seeded-live', files: Record<string, string> = CONFIG): Promise<Workspace> {
    const w = await fx.workspace('on', { main: files, volume: files });
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, ...(state === 'unseeded' ? { path_access: true } : {}) } } })
      .where(eq(projects.projectId, w.projectId));
    if (state === 'seeded' || state === 'seeded-live') expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    // On without the switch: the agent-role backfill job gives each agent with no role `agent-default`, as the
    // switch does (AD86: with the flag on, an agent with no role is a member). Its agents' service accounts first.
    if (state === 'unseeded') {
      for (const path of Object.keys(files)) {
        const name = /^agents\/([^/]+)\.yaml$/.exec(path)?.[1];
        if (name) await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: name });
      }
      await bindAgentDefaultRolesFor(w.projectId);
    }
    if (state === 'seeded-live') await forgetGeneralAccess(w);
    return w;
  }

  /**
   * Make `w` a workspace seeded before general access (A2.12): its general
   * rows deleted, `general` dropped from the seed marker. The next switch or
   * seed writes them again.
   */
  async function forgetGeneralAccess(w: Workspace): Promise<void> {
    await db.execute(sql`
      delete from kortix.role_assignments
       where object_type = 'config' and scope_id::text = ${w.projectId} and principal_type in ('project', 'role')`);
    await db
      .update(projects)
      .set({ metadata: sql`jsonb_set(${projects.metadata}, '{path_access_seed}', (${projects.metadata} -> 'path_access_seed') - 'general')` })
      .where(eq(projects.projectId, w.projectId));
  }

  /** The project's metadata. */
  async function metadataOf(w: Workspace): Promise<Record<string, unknown>> {
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    return (row?.metadata ?? {}) as Record<string, unknown>;
  }

  /** Every config grant of `w` (the general access rows aside: {@link generalRows}): the principal (an agent by name), the tree path, the level and the source, sorted. */
  async function configRows(w: Workspace): Promise<Array<{ who: string; path: string; level: string; source: string }>> {
    const rows = await db.execute<{ principal_type: string; principal_id: string; object_id: string; key: string; source: string; agent_name: string | null }>(sql`
      select ra.principal_type, ra.principal_id, ra.object_id, r.key, ra.source, sa.agent_name
        from kortix.role_assignments ra
        join kortix.roles r on r.role_id = ra.role_id
        left join kortix.service_accounts sa on ra.principal_type = 'service_account' and sa.service_account_id::text = ra.principal_id::text
       where ra.object_type = 'config' and ra.scope_id::text = ${w.projectId} and ra.principal_type not in ('project', 'role')`);
    const level = (key: string) => key.replace('folder-', '').replace('reader', 'read').replace('writer', 'write').replace('manager', 'manage');
    return [...rows]
      .map((r) => ({ who: r.agent_name ? `agent:${r.agent_name}` : `${r.principal_type}:${r.principal_id}`, path: r.object_id, level: level(r.key), source: r.source }))
      .sort((a, b) => `${a.who} ${a.path}`.localeCompare(`${b.who} ${b.path}`));
  }

  /**
   * The stored general access rows of `w` (A2.12), sorted, as `who path level
   * source`: `workspace`, or `role:<key>` (the role's key).
   */
  async function generalRows(w: Workspace): Promise<Array<{ who: string; path: string; level: string; source: string }>> {
    const rows = await db.execute<{ principal_type: string; role_key: string | null; object_id: string; key: string; source: string }>(sql`
      select ra.principal_type, audience.key as role_key, ra.object_id, r.key, ra.source
        from kortix.role_assignments ra
        join kortix.roles r on r.role_id = ra.role_id
        left join kortix.roles audience on ra.principal_type = 'role' and audience.role_id = ra.principal_id
       where ra.object_type = 'config' and ra.scope_id::text = ${w.projectId} and ra.principal_type in ('project', 'role')`);
    const level = (key: string) => key.replace('folder-', '').replace('reader', 'read').replace('writer', 'write').replace('manager', 'manage').replace('lister', 'list');
    return [...rows]
      .map((r) => ({ who: r.principal_type === 'project' ? 'workspace' : `role:${r.role_key ?? 'deleted'}`, path: r.object_id, level: level(r.key), source: r.source }))
      .sort((a, b) => `${a.who} ${a.path}`.localeCompare(`${b.who} ${b.path}`));
  }

  /** The rows of one agent as `[path, level]`, sorted by path. */
  const rowsOf = (rows: Awaited<ReturnType<typeof configRows>>, agent: string) =>
    rows.filter((r) => r.who === `agent:${agent}`).map((r) => [r.path, r.level]).sort((a, b) => a[0]!.localeCompare(b[0]!));

  /** Send `change` as a fresh session of `agent` whose list is `list`; the answer and a held change's reason. */
  async function send(w: Workspace, agent: string, change: string, list: string[] = LISTS[agent]!): Promise<Answer> {
    const { sessionId, bearer } = await fx.agentSession(w, w.owner, list, agent);
    const body = { base: fx.headOf(w), message: `synthetic: ${change} by ${agent}`, ...CHANGES[change]!(w, agent) };
    const r = await call(bearer, 'POST', `/v1/projects/${w.projectId}/config/changes`, body);
    let reason: string | null = null;
    if (r.status === 202) {
      const [cr] = await db
        .select({ metadata: changeRequests.metadata })
        .from(changeRequests)
        .where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.headRef, `held:${sessionId}`)));
      reason = (cr?.metadata as { held_change?: { reason: string } } | undefined)?.held_change?.reason ?? null;
    }
    return { agent, change, status: r.status, outcome: r.body.status ?? null, code: r.body.code ?? null, action: r.body.action ?? null, reason };
  }

  return { fake, fx, setup, teardown, operatorPut, workspaceAt, forgetGeneralAccess, metadataOf, configRows, generalRows, rowsOf, send };
}
