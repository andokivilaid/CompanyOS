/**
 * One file per resource (Drive-style Access Plan AD91, AD92). Maps to spec
 * "Config releases" CFG-30..CFG-34. The operator imports a config whose root
 * declares two connectors and two triggers inline (agents already in their
 * own files) and turns `config_volume` on; the fold switches `path_access`
 * on with it.
 *
 * - CFG-30: the switch moves each connector into
 *   `connectors/<slug>/connector.yaml` and each trigger into
 *   `triggers/<slug>.yaml`, in one version. `kortix.yaml` keeps its root keys
 *   and imports the files. A second switch moves nothing. `kortix config
 *   pull` writes the same files.
 * - CFG-31: a save that declares a connector in `kortix.yaml`, or in another
 *   connector's file, answers 422 `config_resource_file_invalid` and names
 *   the file it belongs in; `kortix config push` exits 1 with the same
 *   sentence. In its own file the connector saves.
 * - CFG-32: a trigger or connector the API creates, and one `kortix
 *   triggers add` / `kortix connectors add` writes in a pulled folder, lands
 *   in its own file. Deleting a trigger removes its file.
 * - CFG-33: a member shared one connector's folder reads that connector and
 *   no other.
 * - CFG-34: `path_access` off: nothing moves, an inline connector saves, and
 *   the API writes new entries into `kortix.yaml`, as before.
 *
 * Every fixture is synthetic.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flow } from '../core/flow';
import type { Client } from '../core/client';
import type { FlowContext } from '../core/types';
import { waitForStatus } from '../core/poll';
import { openWorld, type AgentPrincipalsWorld } from '../fixtures/agent-principals';
import { CliSandbox } from '../fixtures/cli';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const CHANGES = '/v1/workspaces/:projectId/config/changes';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const CONTENT = '/v1/workspaces/:projectId/files/content';
const TRIGGERS = '/v1/workspaces/:projectId/triggers';
const TRIGGER = '/v1/workspaces/:projectId/triggers/:slug';
const CONNECTORS = '/v1/connectors/workspaces/:projectId/connectors';
const DRIVE_FILES = '/v1/drives/:driveId/files';
const DRIVE_FILE = '/v1/drives/:driveId/files/content';
const ACCESS = '/v1/drives/:driveId/access';

const ROOT_KEYS = ['project:', '  name: example-org-one-file', 'default_agent: worker', 'imports:', '  - agents/'];

/** Two connectors and two triggers in the root; the agent in its own file. */
const START: Record<string, string> = {
  'kortix.yaml': [
    ...ROOT_KEYS,
    'connectors:',
    '  - slug: crm',
    '    provider: mcp',
    '    url: https://crm.example.test/mcp',
    '  - slug: tickets',
    '    provider: mcp',
    '    url: https://tickets.example.test/mcp',
    'triggers:',
    '  - slug: nightly',
    '    on:',
    '      cron: "0 0 3 1 1 *"',
    '    run:',
    '      agent: worker',
    '      prompt: Write the synthetic nightly note.',
    '  - slug: weekly',
    '    on:',
    '      cron: "0 0 4 1 1 *"',
    '    run:',
    '      agent: worker',
    '      prompt: Write the synthetic weekly note.',
    '',
  ].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
};

/** The root after the switch: root keys and imports only. */
const ROOT_SPLIT = [...ROOT_KEYS, '  - connectors/crm/connector.yaml', '  - connectors/tickets/connector.yaml', '  - triggers/', ''].join('\n');

const SPLIT_MESSAGE = 'Move each agent, connector, trigger and other resource into its own file';

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};
const check = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(what, got);
};

interface Head {
  id: string;
  message: string;
}

/** One imported workspace, and the reads the flows make on its config. */
class OneFileWorld {
  readonly owner: Client;
  readonly params: { projectId: string };
  constructor(
    readonly ctx: FlowContext,
    readonly world: AgentPrincipalsWorld,
    readonly projectId: string,
  ) {
    this.owner = ctx.client.as(ctx.P.OWNER);
    this.params = { projectId };
  }

  async head(): Promise<Head> {
    return (await this.owner.get(VERSIONS, { params: this.params, query: { limit: 1 } })).status(200).json<{ versions: Head[] }>().versions[0]!;
  }

  /** The text of `path` at the head; null when the file does not exist. */
  async content(path: string): Promise<string | null> {
    const r = await this.owner.get(CONTENT, { params: this.params, query: { path } });
    if (r.statusCode === 404) return null;
    return r.status(200).json<{ content: string }>().content;
  }

  change(client: Client, base: string, files: Array<{ path: string; content: string }>) {
    return client.post(CHANGES, { base, message: 'ke2e: one file per resource', files, removes: [] }, { params: this.params });
  }

  async close(): Promise<void> {
    for (const flag of ['path_access', 'config_volume'] as const) await setFeatureAsOperator(this.ctx, this.projectId, flag, null).catch(() => undefined);
    await this.world.close();
  }
}

/** Commit START, import it, and turn `config_volume` on: with `pathAccess`, the fold switches Drive-style access on too. */
async function importedWorld(ctx: FlowContext, pathAccess: boolean): Promise<OneFileWorld & { team: Awaited<ReturnType<typeof openWorld>>['team'] }> {
  const { team, project, world } = await openWorld(ctx);
  const w = new OneFileWorld(ctx, world, project.id);
  await ctx.step(`the config (two connectors and two triggers in kortix.yaml, the agent in agents/worker.yaml) is committed and imported → 200 imported; config_volume on${pathAccess ? ' (the fold turns path_access on)' : ', path_access held off'} → 200`, async () => {
    await world.commitToMain(START, 'ke2e: resources in the root');
    (await asPlatformAdmin(ctx).post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
    if (!pathAccess) await setFeatureAsOperator(ctx, project.id, 'path_access', false);
    await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
  });
  return Object.assign(w, { team });
}

/** Log `cli` in with a fresh token of OWNER. */
async function ownerLogin(ctx: FlowContext, cli: CliSandbox): Promise<void> {
  const r = await cli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-one-file') }), { noProject: true });
  check(r.exitCode === 0, 'OWNER logs in', r.all);
}

flow(
  'CFG-30',
  {
    domain: 'config-releases',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${VERSIONS}`, `GET ${CONTENT}`],
  },
  async (ctx) => {
    const w = await importedWorld(ctx, true);
    const cli = new CliSandbox('cfg30-owner');
    try {
      let split = '';
      await ctx.step(`the head is the switch's one version "${SPLIT_MESSAGE}"; kortix.yaml keeps its root keys and only imports the files`, async () => {
        const head = await w.head();
        check(head.message.startsWith(SPLIT_MESSAGE), 'the split message', head.message);
        split = head.id;
        check((await w.content('kortix.yaml')) === ROOT_SPLIT, 'the root after the split', await w.content('kortix.yaml'));
      });

      await ctx.step('each connector is in connectors/<slug>/connector.yaml and each trigger in triggers/<slug>.yaml, each file its one entry', async () => {
        for (const [path, own, other] of [
          ['connectors/crm/connector.yaml', 'slug: crm', 'tickets'],
          ['connectors/tickets/connector.yaml', 'slug: tickets', 'crm'],
          ['triggers/nightly.yaml', 'slug: nightly', 'weekly'],
          ['triggers/weekly.yaml', 'slug: weekly', 'nightly'],
        ] as const) {
          const text = (await w.content(path)) ?? fail(`${path} exists`, null);
          check(text.includes(own) && !text.includes(other), `${path} declares ${own} alone`, text);
        }
      });

      await ctx.step('the operator turns path_access off, then on again → 200 each; the second switch moves nothing: the head is the same version', async () => {
        await setFeatureAsOperator(ctx, w.projectId, 'path_access', false);
        (await asPlatformAdmin(ctx).put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: w.projectId } })).status(200).body().has('$.enabled', true);
        const head = await w.head();
        check(head.id === split, 'no new version', head);
      });

      await ctx.step('OWNER runs kortix config pull cfg → exit 0; the folder holds the same layout: kortix.yaml, connectors/crm/connector.yaml, triggers/nightly.yaml', async () => {
        await ownerLogin(ctx, cli);
        const r = await cli.run(['config', 'pull', 'cfg', '--workspace', w.projectId]);
        check(r.exitCode === 0, 'the pull', r.all);
        check(readFileSync(join(cli.cwd, 'cfg', 'kortix.yaml'), 'utf8') === ROOT_SPLIT, 'the pulled root', readFileSync(join(cli.cwd, 'cfg', 'kortix.yaml'), 'utf8'));
        for (const path of ['connectors/crm/connector.yaml', 'connectors/tickets/connector.yaml', 'triggers/nightly.yaml', 'triggers/weekly.yaml']) {
          check(existsSync(join(cli.cwd, 'cfg', path)), `${path} pulled`, path);
        }
      });
    } finally {
      await w.close();
    }
  },
);

const INLINE_EXTRA = `connectors:\n  - slug: extra\n    provider: mcp\n    url: https://extra.example.test/mcp\n`;

flow(
  'CFG-31',
  {
    domain: 'config-releases',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${VERSIONS}`, `GET ${CONTENT}`, `POST ${CHANGES}`],
  },
  async (ctx) => {
    const w = await importedWorld(ctx, true);
    const cli = new CliSandbox('cfg31-owner');
    try {
      let head = '';
      await ctx.step('OWNER saves kortix.yaml with a connector declared inline → 422 config_resource_file_invalid, belongs_in connectors/extra/connector.yaml, paths [kortix.yaml]; the head unchanged', async () => {
        head = (await w.head()).id;
        const r = (await w.change(w.owner, head, [{ path: 'kortix.yaml', content: `${ROOT_SPLIT}${INLINE_EXTRA}` }])).status(422);
        const body = r.json<{ code: string; belongs_in: string; paths: string[]; error: string }>();
        check(body.code === 'config_resource_file_invalid' && body.belongs_in === 'connectors/extra/connector.yaml', 'the code and the file it belongs in', body);
        check(JSON.stringify(body.paths) === JSON.stringify(['kortix.yaml']), 'the path that declares it', body);
        check(body.error === 'Connector "extra" is declared in kortix.yaml. Each connector has its own file: declare it in connectors/extra/connector.yaml. Nothing was saved.', 'the sentence', body.error);
        check((await w.head()).id === head, 'the head unchanged', await w.head());
      });

      await ctx.step("OWNER adds connector extra to connectors/crm/connector.yaml (another connector's file) → 422, belongs_in connectors/extra/connector.yaml, paths [connectors/crm/connector.yaml]", async () => {
        const crm = (await w.content('connectors/crm/connector.yaml')) ?? fail('the crm file', null);
        const r = (await w.change(w.owner, head, [{ path: 'connectors/crm/connector.yaml', content: `${crm}${INLINE_EXTRA.replace('connectors:\n', '')}` }])).status(422);
        const body = r.json<{ code: string; belongs_in: string; paths: string[] }>();
        check(body.code === 'config_resource_file_invalid' && body.belongs_in === 'connectors/extra/connector.yaml', 'the code and the file it belongs in', body);
        check(JSON.stringify(body.paths) === JSON.stringify(['connectors/crm/connector.yaml']), 'the path that declares it', body);
      });

      await ctx.step('OWNER pulls with kortix config pull, adds the connector inline to kortix.yaml and runs kortix config push → exit 1 naming connectors/extra/connector.yaml; the head unchanged', async () => {
        await ownerLogin(ctx, cli);
        check((await cli.run(['config', 'pull', 'cfg', '--workspace', w.projectId])).exitCode === 0, 'the pull', null);
        writeFileSync(join(cli.cwd, 'cfg', 'kortix.yaml'), `${ROOT_SPLIT}${INLINE_EXTRA}`);
        const r = await cli.run(['config', 'push', 'cfg', '--workspace', w.projectId]);
        check(r.exitCode === 1, 'exit 1', r.all);
        check(r.all.includes('declare it in connectors/extra/connector.yaml'), 'the file it belongs in', r.all);
        check((await w.head()).id === head, 'the head unchanged', await w.head());
      });

      await ctx.step('OWNER saves connector extra in connectors/extra/connector.yaml with its import entry → 200 applied', async () => {
        const root = ROOT_SPLIT.replace('  - triggers/\n', '  - triggers/\n  - connectors/extra/connector.yaml\n');
        const r = (await w.change(w.owner, head, [
          { path: 'kortix.yaml', content: root },
          { path: 'connectors/extra/connector.yaml', content: INLINE_EXTRA },
        ])).status(200);
        check(r.json<{ status: string }>().status === 'applied', 'applied', r.json());
        check((await w.content('connectors/extra/connector.yaml')) === INLINE_EXTRA, 'the own file at the head', await w.content('connectors/extra/connector.yaml'));
      });
    } finally {
      await w.close();
    }
  },
);

flow(
  'CFG-32',
  {
    domain: 'config-releases',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${VERSIONS}`, `GET ${CONTENT}`, `POST ${CHANGES}`, `POST ${TRIGGERS}`, `DELETE ${TRIGGER}`, `POST ${CONNECTORS}`],
  },
  async (ctx) => {
    const w = await importedWorld(ctx, true);
    const cli = new CliSandbox('cfg32-owner');
    try {
      await ctx.step('OWNER creates trigger api-made through the API → 2xx; the head has triggers/api-made.yaml, and kortix.yaml is unchanged', async () => {
        (await w.owner.post(TRIGGERS, { name: 'api-made', type: 'change_request', prompt_template: 'Review the synthetic change.' }, { params: w.params })).status([200, 201]);
        const text = (await w.content('triggers/api-made.yaml')) ?? fail('triggers/api-made.yaml exists', null);
        check(text.includes('slug: api-made'), 'the file declares the trigger', text);
        check((await w.content('kortix.yaml')) === ROOT_SPLIT, 'the root unchanged', await w.content('kortix.yaml'));
      });

      await ctx.step('OWNER creates connector api-conn through the API → 2xx; the head has connectors/api-conn/connector.yaml, and kortix.yaml imports it', async () => {
        (await w.owner.post(CONNECTORS, { slug: 'api-conn', provider: 'mcp', url: 'https://api-conn.example.test/mcp', auth: { type: 'none' } }, { params: w.params })).status([200, 201]);
        const text = (await w.content('connectors/api-conn/connector.yaml')) ?? fail('connectors/api-conn/connector.yaml exists', null);
        check(text.includes('slug: api-conn'), 'the file declares the connector', text);
        check((await w.content('kortix.yaml'))?.includes('  - connectors/api-conn/connector.yaml\n') === true, 'the root imports it', await w.content('kortix.yaml'));
      });

      await ctx.step('OWNER deletes trigger api-made through the API → 2xx; triggers/api-made.yaml is gone', async () => {
        (await w.owner.del(TRIGGER, { params: { ...w.params, slug: 'api-made' } })).status([200, 204]);
        check((await w.content('triggers/api-made.yaml')) === null, 'the file is gone', await w.content('triggers/api-made.yaml'));
      });

      await ctx.step('in a pulled folder, kortix triggers add cli-made and kortix connectors add cli-conn → exit 0, each printing its own file; kortix config push → exit 0; the head has both files', async () => {
        await ownerLogin(ctx, cli);
        check((await cli.run(['config', 'pull', 'cfg', '--workspace', w.projectId])).exitCode === 0, 'the pull', null);
        const folder = join(cli.cwd, 'cfg');
        const trigger = await cli.run(['triggers', 'add', 'cli-made', '--type', 'cron', '--cron', '0 0 5 1 1 *', '--prompt', 'Write the synthetic CLI note.'], { cwd: folder });
        check(trigger.exitCode === 0 && trigger.stdout.includes('to triggers/cli-made.yaml'), 'the trigger in its own file', trigger.all);
        const connector = await cli.run(['connectors', 'add', 'cli-conn', '--provider', 'mcp', '--url', 'https://cli-conn.example.test/mcp'], { cwd: folder });
        check(connector.exitCode === 0 && connector.stdout.includes('to connectors/cli-conn/connector.yaml'), 'the connector in its own file', connector.all);
        const pushed = await cli.run(['config', 'push', 'cfg', '--workspace', w.projectId]);
        check(pushed.exitCode === 0, 'the push', pushed.all);
        check((await w.content('triggers/cli-made.yaml'))?.includes('slug: cli-made') === true, 'triggers/cli-made.yaml at the head', await w.content('triggers/cli-made.yaml'));
        check((await w.content('connectors/cli-conn/connector.yaml'))?.includes('slug: cli-conn') === true, 'connectors/cli-conn/connector.yaml at the head', null);
        const root = (await w.content('kortix.yaml')) ?? '';
        check(root.includes('  - connectors/cli-conn/connector.yaml\n') && !root.includes('\ntriggers:') && !root.includes('\nconnectors:'), 'the root imports, declares nothing', root);
      });
    } finally {
      await w.close();
    }
  },
);

flow(
  'CFG-33',
  {
    domain: 'config-releases',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${DRIVE_FILES}`, `GET ${DRIVE_FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`],
  },
  async (ctx) => {
    const w = await importedWorld(ctx, true);
    try {
      const member = await w.team.addMember('member');
      await w.team.grantProjectRole(w.projectId, member.userId!, 'member');
      const asMember = ctx.client.as(member);
      let driveId = '';
      const read = (as: Client, path: string) => as.get(DRIVE_FILE, { params: { driveId }, query: { path } });

      await ctx.step('a member (project role member) reaches the drive and opens neither connector file: each is named by the default "Can list" (AD82) → 403 list_only each', async () => {
        driveId = (await w.owner.get('/v1/drives', { query: { projectId: w.projectId } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        // Each API process caches membership for up to 15 s.
        await waitForStatus(() => asMember.get('/v1/drives', { query: { projectId: w.projectId } }), 200);
        (await read(asMember, '/Config/connectors/crm/connector.yaml')).status(403).body().has('$.code', 'list_only');
        (await read(asMember, '/Config/connectors/tickets/connector.yaml')).status(403).body().has('$.code', 'list_only');
      });

      await ctx.step("OWNER shares the folder /Config/connectors/crm with the member at read → 200", async () => {
        (await w.owner.put(ACCESS, { path: '/Config/connectors/crm', principalType: 'user', principalId: member.userId!, level: 'read' }, { params: { driveId } })).status(200);
      });

      await ctx.step("the member reads /Config/connectors/crm/connector.yaml → 200 (the crm connector); tickets' file → 403 list_only; the folder lists crm at read, tickets by name only", async () => {
        await waitForStatus(() => read(asMember, '/Config/connectors/crm/connector.yaml'), 200);
        const text = (await read(asMember, '/Config/connectors/crm/connector.yaml')).status(200).text();
        check(text.includes('slug: crm'), 'the crm connector', text);
        (await read(asMember, '/Config/connectors/tickets/connector.yaml')).status(403).body().has('$.code', 'list_only');
        const listed = (await asMember.get(DRIVE_FILES, { params: { driveId }, query: { path: '/Config/connectors' } })).status(200).json<{ entries: Array<{ path: string; access?: string }> }>();
        const paths = listed.entries.map((e) => `${e.path}:${e.access}`).sort();
        check(JSON.stringify(paths) === JSON.stringify(['/Config/connectors/crm:read', '/Config/connectors/tickets:list']), 'crm at read, tickets by name', paths);
        const access = (await asMember.get(ACCESS, { params: { driveId }, query: { path: '/Config/connectors/crm/connector.yaml' } })).status(200).json<{ access: string }>();
        check(access.access === 'read', 'read on the file, from the folder', access);
      });
    } finally {
      await w.close();
    }
  },
);

flow(
  'CFG-34',
  {
    domain: 'config-releases',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${VERSIONS}`, `GET ${CONTENT}`, `POST ${CHANGES}`, `POST ${TRIGGERS}`, `POST ${CONNECTORS}`],
  },
  async (ctx) => {
    const w = await importedWorld(ctx, false);
    try {
      let head = '';
      await ctx.step('path_access off: the head is the import; kortix.yaml still declares the connectors and triggers; triggers/nightly.yaml does not exist', async () => {
        const h = await w.head();
        check(h.message.startsWith('Import from git'), 'the import is the head', h.message);
        head = h.id;
        check((await w.content('kortix.yaml')) === START['kortix.yaml'], 'the root as committed', await w.content('kortix.yaml'));
        check((await w.content('triggers/nightly.yaml')) === null, 'no trigger file', null);
      });

      await ctx.step('OWNER saves kortix.yaml with one more connector inline → 200 applied', async () => {
        const root = START['kortix.yaml']!.replace('triggers:\n', `${INLINE_EXTRA.replace('connectors:\n', '')}triggers:\n`);
        const r = (await w.change(w.owner, head, [{ path: 'kortix.yaml', content: root }])).status(200);
        check(r.json<{ status: string }>().status === 'applied', 'applied', r.json());
      });

      await ctx.step('OWNER creates trigger api-made and connector api-conn through the API → 2xx each; both land in kortix.yaml, no own file', async () => {
        (await w.owner.post(TRIGGERS, { name: 'api-made', type: 'change_request', prompt_template: 'Review the synthetic change.' }, { params: w.params })).status([200, 201]);
        (await w.owner.post(CONNECTORS, { slug: 'api-conn', provider: 'mcp', url: 'https://api-conn.example.test/mcp', auth: { type: 'none' } }, { params: w.params })).status([200, 201]);
        const root = (await w.content('kortix.yaml')) ?? '';
        check(root.includes('slug: api-made') && root.includes('slug: api-conn') && root.includes('slug: extra'), 'the root declares them', root);
        check((await w.content('triggers/api-made.yaml')) === null && (await w.content('connectors/api-conn/connector.yaml')) === null, 'no own files', null);
      });
    } finally {
      await w.close();
    }
  },
);
