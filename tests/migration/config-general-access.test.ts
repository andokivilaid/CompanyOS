import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Ports, computePorts, repoRoot, runMigrate, sh } from '../../scripts/worktree/lib';

// Drive-style Access Plan A2.12 (AD40): general access lives in
// kortix.role_assignments as config grants, and a new principal kind `role`
// names the role a row reaches. The two migrations widen the principal-type
// CHECK and add a shape CHECK for `role` rows, both NOT VALID, then validate
// them. This test proves, on a throwaway Postgres with synthetic rows:
//
//   - the two migrations apply over a table that holds a row of every
//     principal kind the old CHECK accepted, and both CHECKs end validated;
//   - a `role` row stored as the API stores it (a config grant on the
//     project scope) is accepted;
//   - a `role` row without an object, on the account scope, and an unknown
//     principal kind are each refused.
//
//   bun test tests/migration/config-general-access.test.ts   (needs docker)

const dockerOk = sh(['docker', 'info']).ok;
const CONTAINER = 'kortix-config-general-access-test';
// Below 32768, outside Linux's ephemeral range (see credit-rpc-overloads.test.ts).
const PORT = Number(process.env.CONFIG_GENERAL_ACCESS_TEST_PORT || 5455);
const ROOT = repoRoot();
const ports: Ports = { ...computePorts(0), sbDb: PORT };
const url = `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`;

const WIDEN = '20261212132100000_config_general_access';
const VALIDATE = '20261212132101000_config_general_access_validate';
const OLD_KINDS = ['user', 'group', 'service_account', 'pending', 'project'];

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const ROLE = '00000000-0000-4000-8000-0000000000c1';

function psql(sql: string): string {
  const res = sh(['psql', url, '-q', '-v', 'ON_ERROR_STOP=1', '-tAc', sql]);
  if (!res.ok) throw new Error(`psql failed: ${res.stderr}\n${sql}`);
  return res.stdout.trim();
}

/** The error psql prints for `sql`, or '' when it succeeds. */
function refusal(sql: string): string {
  const res = sh(['psql', url, '-q', '-v', 'ON_ERROR_STOP=1', '-tAc', sql]);
  return res.ok ? '' : res.stderr.trim();
}

/** One role_assignments insert for the synthetic account, project and role; `fields` override the defaults. */
function assignment(fields: Record<string, string | null>): string {
  const row: Record<string, string | null> = {
    account_id: ACCOUNT,
    principal_type: 'user',
    principal_id: crypto.randomUUID(),
    role_id: ROLE,
    scope_type: 'project',
    scope_id: PROJECT,
    object_type: null,
    object_id: null,
    ...fields,
  };
  const cols = Object.keys(row);
  const values = cols.map((c) => (row[c] === null ? 'null' : `'${row[c]}'`));
  return `insert into kortix.role_assignments (${cols.join(', ')}) values (${values.join(', ')})`;
}

const constraint = (name: string) =>
  psql(`select coalesce((select convalidated::text || ' ' || pg_get_constraintdef(oid) from pg_constraint
         where conrelid = 'kortix.role_assignments'::regclass and conname = '${name}'), 'absent')`);

const suite = dockerOk ? describe : describe.skip;

suite('config general access: role principal kind (throwaway Postgres)', () => {
  let firstCode = -1;
  let replayCode = -1;
  let rowsBefore = '';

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

    // Back to the schema before the two migrations: the old CHECK, no shape CHECK, no ledger rows.
    psql(`alter table kortix.role_assignments drop constraint role_assignments_role_principal_shape_check`);
    psql(`alter table kortix.role_assignments drop constraint role_assignments_principal_type_check`);
    psql(`alter table kortix.role_assignments add constraint role_assignments_principal_type_check
            check (principal_type in (${OLD_KINDS.map((k) => `'${k}'`).join(', ')}))`);
    psql(`delete from kortix_migrations.pgmigrations where name in ('${WIDEN}', '${VALIDATE}')`);

    // Synthetic rows of every kind the old CHECK accepted.
    psql(`insert into kortix.accounts (account_id, name) values ('${ACCOUNT}', 'Synthetic account')`);
    psql(`insert into kortix.projects (project_id, account_id, name, repo_url) values ('${PROJECT}', '${ACCOUNT}', 'Synthetic project', 'https://example.test/repo.git')`);
    psql(`insert into kortix.roles (role_id, account_id, key, name, scope_type) values ('${ROLE}', '${ACCOUNT}', 'synthetic-role', 'Synthetic role', 'project')`);
    const folderReader = psql(`select role_id from kortix.roles where account_id is null and key = 'folder-reader'`);
    psql(`begin;
      ${assignment({ principal_type: 'user' })};
      ${assignment({ principal_type: 'group' })};
      ${assignment({ principal_type: 'service_account' })};
      ${assignment({ principal_type: 'pending' })};
      ${assignment({ principal_type: 'project', principal_id: PROJECT, role_id: folderReader, object_type: 'config', object_id: '/Agents' })};
      commit;`);
    rowsBefore = psql(`select string_agg(principal_type, ',' order by principal_type) from kortix.role_assignments`);
    replayCode = await runMigrate(ROOT, ports);
  }, 300_000);

  afterAll(() => {
    sh(['docker', 'rm', '-f', '-v', CONTAINER]);
  });

  test('the whole chain applies on a fresh database', () => {
    expect(firstCode).toBe(0);
  });

  test('both migrations apply over a row of every old principal kind, and both CHECKs end validated', () => {
    expect(rowsBefore).toBe('group,pending,project,service_account,user');
    expect(replayCode).toBe(0);
    expect(psql(`select count(*) from kortix_migrations.pgmigrations where name in ('${WIDEN}', '${VALIDATE}')`)).toBe('2');
    expect(constraint('role_assignments_principal_type_check')).toMatch(/^true CHECK .*'project'.*'role'/);
    expect(constraint('role_assignments_role_principal_shape_check')).toMatch(/^true CHECK /);
  });

  test("a role row as the API stores it is accepted; one without an object, on the account scope, or an unknown kind is refused", () => {
    const folderWriter = psql(`select role_id from kortix.roles where account_id is null and key = 'folder-writer'`);
    const stored = { principal_type: 'role', principal_id: ROLE, role_id: folderWriter, object_type: 'config', object_id: '/Skills' };
    expect(refusal(assignment(stored))).toBe('');
    expect(refusal(assignment({ ...stored, object_type: null, object_id: null }))).toContain('role_assignments_role_principal_shape_check');
    expect(refusal(assignment({ ...stored, scope_type: 'account', scope_id: null, object_type: null, object_id: null }))).toContain(
      'role_assignments_role_principal_shape_check',
    );
    expect(refusal(assignment({ ...stored, principal_type: 'everyone' }))).toContain('role_assignments_principal_type_check');
  });
});

if (!dockerOk) {
  // biome-ignore lint/suspicious/noSkippedTests: This integration suite requires a running Docker daemon.
  test.skip('config general access migration (docker unavailable — skipped)', () => {});
}
