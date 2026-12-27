import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Ports, computePorts, repoRoot, runMigrate, sh } from '../../scripts/worktree/lib';

// Decision AD81: with `path_access` on, Files shows the config at one folder,
// `/Config`, path for path. The migration moves the stored config grants
// (`object_type = 'config'`) off the old top folders. This test proves, on a
// throwaway Postgres with synthetic rows:
//
//   - `/Agents…` moves to `/Config/agents…` and `/Skills…` to
//     `/Config/skills…`, each row keeping its principal, role and source;
//   - a row on `/Config` (the rest, before) becomes one row per rest tree
//     (the root manifest and the fixed folders), never one on `/Config`, so
//     it does not widen to the agent files and the skills;
//   - a moved row whose identity is already at the new path goes, and the
//     existing row stays;
//   - rows of another object type do not move.
//
//   bun test tests/migration/config-tree-one-folder.test.ts   (needs docker)

const dockerOk = sh(['docker', 'info']).ok;
const CONTAINER = 'kortix-config-tree-one-folder-test';
// Below 32768, outside Linux's ephemeral range (see credit-rpc-overloads.test.ts).
const PORT = Number(process.env.CONFIG_TREE_ONE_FOLDER_TEST_PORT || 5456);
const ROOT = repoRoot();
const ports: Ports = { ...computePorts(0), sbDb: PORT };
const url = `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`;

const MIGRATION = '20261215144654336_config_tree_one_folder';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const AGENT = '00000000-0000-4000-8000-0000000000d1';
const PERSON = '00000000-0000-4000-8000-0000000000e1';
const ROLE = '00000000-0000-4000-8000-0000000000c1';

const REST = [
  '/Config/.kortix/opencode',
  '/Config/commands',
  '/Config/connectors',
  '/Config/evals',
  '/Config/harnesses/opencode',
  '/Config/kortix.yaml',
  '/Config/prompts',
  '/Config/tools',
  '/Config/triggers',
  '/Config/workflows',
];

function psql(sql: string): string {
  const res = sh(['psql', url, '-q', '-v', 'ON_ERROR_STOP=1', '-tAc', sql]);
  if (!res.ok) throw new Error(`psql failed: ${res.stderr}\n${sql}`);
  return res.stdout.trim();
}

/** One config grant of the synthetic project; `fields` override the defaults. */
function grant(fields: Record<string, string>): string {
  const row: Record<string, string> = {
    account_id: ACCOUNT,
    principal_type: 'service_account',
    principal_id: AGENT,
    role_id: '',
    scope_type: 'project',
    scope_id: PROJECT,
    object_type: 'config',
    object_id: '',
    source: 'seed',
    ...fields,
  };
  const cols = Object.keys(row);
  return `insert into kortix.role_assignments (${cols.join(', ')}) values (${cols.map((c) => `'${row[c]}'`).join(', ')})`;
}

/** The config grants of `principal`, as `<object_id> <role key> <source>`, in path order. */
function grantsOf(principal: string): string[] {
  const out = psql(`select ra.object_id || ' ' || r.key || ' ' || ra.source from kortix.role_assignments ra
    join kortix.roles r on r.role_id = ra.role_id
    where ra.object_type = 'config' and ra.principal_id = '${principal}' order by ra.object_id collate "C", r.key collate "C"`);
  return out ? out.split('\n') : [];
}

const suite = dockerOk ? describe : describe.skip;

suite('config tree in one folder: config grants move to /Config (throwaway Postgres)', () => {
  let firstCode = -1;
  let replayCode = -1;

  beforeAll(async () => {
    sh(['docker', 'rm', '-f', '-v', CONTAINER]);
    const up = sh([
      'docker', 'run', '-d', '--name', CONTAINER,
      '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_DB=postgres',
      '--tmpfs', '/var/lib/postgresql/data', '-p', `127.0.0.1:${PORT}:5432`,
      'postgres:16-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
    ]);
    if (!up.ok) throw new Error(`could not start test container: ${up.stderr}`);
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      ready = sh(['psql', url, '-tAc', 'select 1']).ok;
      if (!ready) await Bun.sleep(1000);
    }
    if (!ready) throw new Error('test Postgres never became ready');
    firstCode = await runMigrate(ROOT, ports);

    // Rows as the old layout stored them, then the migration again.
    psql(`delete from kortix_migrations.pgmigrations where name = '${MIGRATION}'`);
    psql(`insert into kortix.accounts (account_id, name) values ('${ACCOUNT}', 'Synthetic account')`);
    psql(`insert into kortix.projects (project_id, account_id, name, repo_url) values ('${PROJECT}', '${ACCOUNT}', 'Synthetic project', 'https://example.test/repo.git')`);
    psql(`insert into kortix.roles (role_id, account_id, key, name, scope_type) values ('${ROLE}', '${ACCOUNT}', 'synthetic-role', 'Synthetic role', 'project')`);
    const reader = psql(`select role_id from kortix.roles where account_id is null and key = 'folder-reader'`);
    const writer = psql(`select role_id from kortix.roles where account_id is null and key = 'folder-writer'`);
    const manager = psql(`select role_id from kortix.roles where account_id is null and key = 'folder-manager'`);
    psql(`begin;
      ${grant({ role_id: reader, object_id: '/Agents/alpha.yaml' })};
      ${grant({ role_id: reader, object_id: '/Skills' })};
      ${grant({ role_id: writer, object_id: '/Config' })};
      ${grant({ principal_type: 'user', principal_id: PERSON, role_id: manager, object_id: '/Agents', source: 'manual' })};
      ${grant({ principal_type: 'user', principal_id: PERSON, role_id: writer, object_id: '/Skills/pdf/SKILL.md', source: 'manual' })};
      ${grant({ principal_type: 'user', principal_id: PERSON, role_id: reader, object_id: '/Config/agents', source: 'manual' })};
      ${grant({ principal_type: 'user', principal_id: PERSON, role_id: reader, object_id: '/Agents', source: 'manual' })};
      ${grant({ principal_type: 'role', principal_id: ROLE, role_id: writer, object_id: '/Config', source: 'seed' })};
      ${grant({ principal_type: 'user', principal_id: PERSON, role_id: reader, object_type: 'folder', object_id: '/Agents/alpha', source: 'manual' })};
      commit;`);
    replayCode = await runMigrate(ROOT, ports);
  }, 300_000);

  afterAll(() => {
    sh(['docker', 'rm', '-f', '-v', CONTAINER]);
  });

  test('the whole chain applies on a fresh database, and again over old-layout rows', () => {
    expect(firstCode).toBe(0);
    expect(replayCode).toBe(0);
    expect(psql(`select count(*) from kortix_migrations.pgmigrations where name = '${MIGRATION}'`)).toBe('1');
  });

  test("an agent's seed rows move: its file, the skills folder, and the rest tree by tree, none on /Config", () => {
    expect(grantsOf(AGENT)).toEqual(
      [
        '/Config/agents/alpha.yaml folder-reader seed',
        '/Config/skills folder-reader seed',
        ...REST.map((tree) => `${tree} folder-writer seed`),
      ].sort(),
    );
  });

  test("a person's shares move below /Config; a row already at the new path keeps its own identity once", () => {
    expect(grantsOf(PERSON)).toEqual(['/Config/agents folder-manager manual', '/Config/agents folder-reader manual', '/Config/skills/pdf/SKILL.md folder-writer manual']);
    expect(psql(`select count(*) from kortix.role_assignments where object_type = 'folder' and object_id = '/Agents/alpha'`)).toBe('1');
  });

  test("a role's general access on /Config becomes rows on the rest's trees", () => {
    expect(grantsOf(ROLE)).toEqual(REST.map((tree) => `${tree} folder-writer seed`));
  });

  test('no config grant names an old top folder', () => {
    expect(psql(`select count(*) from kortix.role_assignments where object_type = 'config' and (object_id = '/Config' or object_id like '/Agents%' or object_id like '/Skills%')`)).toBe('0');
  });
});

if (!dockerOk) {
  // biome-ignore lint/suspicious/noSkippedTests: This integration suite requires a running Docker daemon.
  test.skip('config tree in one folder migration (docker unavailable — skipped)', () => {});
}
