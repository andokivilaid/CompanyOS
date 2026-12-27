/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * an eval job runs only agents its caller may run, and an eval route reads
 * only tasks its caller may read (Drive-style Access Plan A8.3, findings 3
 * and 7 of the security review).
 *
 * - A trial is a session of its agent, with that agent's connectors and
 *   secrets. RUNNER may run `reader` and not `drafter`: a job, a dry run, a
 *   rerun and a retry that name `drafter` answer 403 `agent_not_accessible`
 *   and queue nothing. `oracle` and `nop` run a task's own script in an
 *   agent's sandbox, so the job stores one RUNNER may run, and is refused
 *   where there is none. The job stores the agent `default` stands for too:
 *   the one that was asked about is the one that runs.
 * - A workspace that started closed (`path_access`): the suites, a task, its
 *   files and its results stay hidden until the task's folder is shared, and
 *   no job runs it. A suite whose manifest or file is hidden is not found by
 *   name, and a hidden folder's README is not served.
 * - A job and its trials hold text of those files: a trial of a hidden task is
 *   not found, its session log and test output go with the task's folder, and
 *   the config of a suite's job goes with the file that declares the suite.
 * - In a workspace switched on later, a person whose role does not read files
 *   starts a job only on a task shared with them: the trial's session holds
 *   the task's files. They keep the trials they list today, without that text.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { clearWorkspaceFacts } = await import('../iam/workspace-facts');
const { loadProjectRow } = await import('../projects/surface');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { eq, sql } = await import('drizzle-orm');
const { evalJobs, evalTrials, projects } = await import('@kortix/db');
const { EvalJobConfigSchema } = await import('@kortix/api-contract');
const { bootedAgent } = await import('../projects/evals/config');
const { insertRetry, keptAgentsOf } = await import('../projects/evals/store');
const evalStorage = await import('../projects/evals/storage');
const { errorPolicyFor } = await import('../projects/evals/scoring');
const { config } = await import('../config');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-eval-scope-');
const { fx, workspaceAt } = world;
// Only the Files availability test reads the key: every volume request is faked.
const previousKey = config.PLATINUM_API_KEY;

beforeAll(async () => {
  config.PLATINUM_API_KEY = 'synthetic-inert-unusable';
  await world.setup('integration-eval-caller-scope');
});
afterAll(async () => {
  config.PLATINUM_API_KEY = previousKey;
  await world.teardown();
});

const TASK = 'evals/tasks/answer';
/** A task whose verifier runs in a sandbox of its own. */
const SEPARATE = 'evals/tasks/separate';
const FILES: Record<string, string> = {
  'kortix.yaml': [
    'default_agent: drafter',
    'agents:',
    ...['drafter', 'reader'].flatMap((name) => agentFile(name, LISTS[name]!, `Synthetic ${name}.`).split('\n').slice(1).filter(Boolean)),
    'evals:',
    '  smoke:',
    '    tasks:',
    `      - path: ${TASK}`,
    '    agents:',
    '      - name: reader',
    '  nightly:',
    '    config: evals/nightly.yaml',
    '',
  ].join('\n'),
  [`${TASK}/task.toml`]: 'version = "1.0"\n',
  [`${TASK}/instruction.md`]: 'A synthetic instruction.\n',
  [`${TASK}/tests/test.sh`]: '#!/bin/sh\necho 1\n',
  [`${TASK}/README.md`]: '# Synthetic task\n',
  [`${SEPARATE}/task.toml`]: 'version = "1.0"\n\n[verifier]\nenvironment_mode = "separate"\n\n[verifier.environment]\ndocker_image = "example.test/verifier:1"\n',
  [`${SEPARATE}/instruction.md`]: 'A synthetic instruction.\n',
  [`${SEPARATE}/tests/test.sh`]: '#!/bin/sh\necho 1\n',
  'evals/README.md': '# What the hidden folder holds\n',
  'evals/nightly.yaml': `tasks:\n  - path: ${TASK}\nagents:\n  - name: reader\n`,
};
const ROLE = ['project.read', 'project.file.read', 'project.agent.read', 'project.session.start', 'project.session.read'];

const base = (w: Workspace) => `/v1/projects/${w.projectId}/evals`;
const get = (as: Workspace, path: string) => call(as, 'GET', `${base(as)}${path}`);
const post = (as: Workspace, path: string, body: Record<string, unknown> = {}) => call(as, 'POST', `${base(as)}${path}`, body);
const jobsOf = async (w: Workspace) => (await db.select().from(evalJobs).where(eq(evalJobs.projectId, w.projectId))).length;
/** A job config that runs the task with `agents`. */
const jobWith = (...agents: string[]) => ({ config: { tasks: [{ path: TASK }], agents: agents.map((name) => ({ name })) } });

/** `w` with evals on and a person who may run the agents `may`. */
async function withRunner(w: Workspace, may: string[] = ['reader'], actions = ROLE) {
  await db
    .update(projects)
    .set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental}', coalesce(${projects.metadata} -> 'experimental', '{}'::jsonb) || '{"evals": true}'::jsonb)` })
    .where(eq(projects.projectId, w.projectId));
  const runner = await personWithId(w, { actions }, 'runner');
  for (const agent of may) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: runner.userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  return { w, runner, as: fx.as(w, runner.bearer) };
}

/** An ended job of `w` with one ended trial of `agent`. */
async function endedJob(w: Workspace, agent: string, startedBy: Record<string, unknown> = {}, task = TASK) {
  const [job] = await db
    .insert(evalJobs)
    .values({ projectId: w.projectId, accountId: w.accountId, jobName: `synthetic-${crypto.randomUUID().slice(0, 8)}`, commitSha: fx.headOf(w), config: EvalJobConfigSchema.parse({}), folder: '/Evals/synthetic', status: 'completed', createdBy: w.owner, startedBy })
    .returning({ jobId: evalJobs.jobId });
  const [trial] = await db
    .insert(evalTrials)
    .values({ jobId: job!.jobId, projectId: w.projectId, trialName: 'synthetic-trial', taskName: 'answer', taskRef: { kind: 'repo', path: task }, agent, attempt: 1, status: 'completed' })
    .returning({ trialId: evalTrials.trialId });
  return { job: job!.jobId, trial: trial!.trialId };
}

describe('a job runs only agents its caller may run', () => {
  test('create and dry run: 403 for an agent they may not run, and nothing is queued; one they may run starts', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    for (const [body, agent] of [[jobWith('drafter'), 'drafter'], [jobWith('reader', 'drafter'), 'drafter'], [jobWith('default'), 'drafter']] as const) {
      for (const extra of [{}, { dry_run: true }]) {
        const r = await post(as, '/jobs', { ...body, ...extra });
        expect([agent, r.status, r.body.code]).toEqual([agent, 403, 'agent_not_accessible']);
        expect(String(r.body.error)).toContain(agent);
      }
    }
    expect(await jobsOf(w)).toBe(0);
    expect((await post(as, '/jobs', { suite: 'smoke' })).status).toBe(201);
    expect((await post(w, '/jobs', jobWith('drafter'))).status).toBe(201);
    expect(await jobsOf(w)).toBe(2);
  });

  test('a role that does not read agents starts none by a job, also one granted to the caller: the session start asks the same', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES), ['reader'], ROLE.filter((action) => action !== 'project.agent.read'));
    // An account with one workspace gives each member the Member role, which reads agents. Here only the custom role counts.
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const of = await endedJob(w, 'reader', { principal_type: 'human', sandbox_agent: 'reader' });
    const retry = `/jobs/${of.job}/trials/${of.trial}/retry`;
    for (const [path, body] of [['/jobs', jobWith('reader')], ['/jobs', { ...jobWith('reader'), dry_run: true }], ['/jobs', jobWith('oracle')], [`/jobs/${of.job}/rerun`, {}], [retry, {}]] as const) {
      expect([path, (await post(as, path, body)).status]).toEqual([path, 403]);
    }
    expect(await jobsOf(w)).toBe(1);
  });

  test("oracle and nop run in the sandbox of an agent the caller may run: the job keeps it; none, 403", async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const started = await post(as, '/jobs', jobWith('oracle', 'nop'));
    expect(started.status).toBe(201);
    const stored = async (id: unknown) => ((await db.select({ startedBy: evalJobs.startedBy }).from(evalJobs).where(eq(evalJobs.jobId, String(id))))[0]!.startedBy as { sandbox_agent?: string }).sandbox_agent;
    expect(await stored((started.body.job as { job_id: string }).job_id)).toBe('reader');
    const byOwner = await post(w, '/jobs', jobWith('oracle'));
    expect(await stored((byOwner.body.job as { job_id: string }).job_id)).toBe('drafter');

    const none = await withRunner(await workspaceAt('off', FILES), []);
    const refused = await post(none.as, '/jobs', jobWith('oracle'));
    expect([refused.status, refused.body.code]).toEqual([403, 'agent_not_accessible']);
    expect(await jobsOf(none.w)).toBe(0);
  });

  test('rerun and retry: 403 for a trial of an agent they may not run, and for oracle in the sandbox of one', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const closed = await endedJob(w, 'drafter');
    const oracle = await endedJob(w, 'oracle', { principal_type: 'human', sandbox_agent: 'drafter' });
    // A job queued before the agent was stored: the runner boots the first agent kortix.yaml declares.
    const before = await endedJob(w, 'oracle');
    // A separate verifier runs its script in that sandbox too, whatever agent the trial names.
    const separate = await endedJob(w, 'reader', { principal_type: 'human', sandbox_agent: 'drafter' }, SEPARATE);
    const open = await endedJob(w, 'reader', { principal_type: 'human', sandbox_agent: 'drafter' });
    const retry = (of: { job: string; trial: string }) => `/jobs/${of.job}/trials/${of.trial}/retry`;
    for (const path of [`/jobs/${closed.job}/rerun`, retry(closed), retry(oracle), retry(before), retry(separate)]) {
      const r = await post(as, path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'agent_not_accessible']);
    }
    expect(await jobsOf(w)).toBe(5);
    expect((await db.select().from(evalTrials).where(eq(evalTrials.projectId, w.projectId))).length).toBe(5);
    expect((await post(as, `/jobs/${open.job}/rerun`)).status).toBe(201);
    expect((await post(as, retry(open))).status).toBe(201);
    expect((await post(w, `/jobs/${closed.job}/rerun`)).status).toBe(201);
    expect((await post(w, retry(before))).status).toBe(201);
  });

  test('`default` is the agent a session runs today, never the one an older version names; the job keeps it, and a retry asks about it', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const startedBy = async (id: unknown) => (await db.select({ startedBy: evalJobs.startedBy }).from(evalJobs).where(eq(evalJobs.jobId, String(id))))[0]!.startedBy as { default_agent?: string; sandbox_agent?: string };
    const jobOf = (r: { body: Record<string, unknown> }) => (r.body.job as { job_id: string }).job_id;
    const manifest = (agent: string) => FILES['kortix.yaml']!.replace('default_agent: drafter', `default_agent: ${agent}`);
    const publish = async (agent: string) => {
      const saved = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: the default agent', files: [{ path: 'kortix.yaml', content: manifest(agent) }], removes: [] });
      expect(saved.status).toBe(200);
      return fx.headOf(w);
    };
    const older = await publish('reader');
    const allowed = await post(as, '/jobs', jobWith('default'));
    expect(allowed.status).toBe(201);
    expect(await startedBy(jobOf(allowed))).toMatchObject({ default_agent: 'reader', sandbox_agent: 'reader' });

    await publish('drafter');
    const refused = await post(as, '/jobs', { ...jobWith('default'), ref: older });
    expect([refused.status, refused.body.code]).toEqual([403, 'agent_not_accessible']);

    // A retry boots the agent the job keeps, whatever the default is by then.
    const retry = async (started: Record<string, unknown>, agent: string) => {
      const of = await endedJob(w, agent, { principal_type: 'human', ...started });
      return (await post(as, `/jobs/${of.job}/trials/${of.trial}/retry`)).status;
    };
    expect(await retry({ default_agent: 'reader', sandbox_agent: 'reader' }, 'default')).toBe(201);
    expect(await retry({ default_agent: 'drafter', sandbox_agent: 'reader' }, 'default')).toBe(403);
    expect(await retry({ sandbox_agent: 'reader' }, 'default')).toBe(403);
    // My Kortix as the stored sandbox agent, which every member may run: asked about as itself, never as the default.
    expect(await retry({ sandbox_agent: 'mykortix' }, 'oracle')).toBe(201);
    expect(await retry({ sandbox_agent: 'default' }, 'oracle')).toBe(403);
  });

  test('a retry of a job that kept no agent boots the agent it was asked about, whatever the default is when the runner starts it; so does the retry of that run', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const manifest = (agent: string) => ({ base: fx.headOf(w), message: 'synthetic: the default agent', files: [{ path: 'kortix.yaml', content: FILES['kortix.yaml']!.replace('default_agent: drafter', `default_agent: ${agent}`) }], removes: [] });
    const publish = async (agent: string) => expect((await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, manifest(agent))).status).toBe(200);
    await publish('reader');
    // Jobs queued before an agent was stored on them.
    const trials: string[] = [];
    const legacy = { principal_type: 'human', sandbox_agent: 'reader' };
    const of = await endedJob(w, 'default', legacy);
    const retried = await post(as, `/jobs/${of.job}/trials/${of.trial}/retry`);
    expect(retried.status).toBe(201);
    trials.push((retried.body.trial as { trial_id: string }).trial_id);
    const boots = async (trialId: string) => {
      const [job] = await db.select().from(evalJobs).where(eq(evalJobs.jobId, of.job));
      const [trial] = await db.select().from(evalTrials).where(eq(evalTrials.trialId, trialId));
      const { default_agent } = keptAgentsOf(job!, trial!);
      return [trial!.agent, bootedAgent(trial!.agent, { default_agent }, true)];
    };
    await publish('drafter');
    expect(await boots(trials[0]!)).toEqual(['default', 'reader']);
    // The runner's own retry of that run, and a person's, keep it.
    const [run] = await db.select().from(evalTrials).where(eq(evalTrials.trialId, trials[0]!));
    const again = await insertRetry(run!);
    expect(await boots(again!.trialId)).toEqual(['default', 'reader']);
    await db.update(evalTrials).set({ status: 'completed' }).where(eq(evalTrials.trialId, again!.trialId));
    const byPerson = await post(as, `/jobs/${of.job}/trials/${again!.trialId}/retry`);
    expect(byPerson.status).toBe(201);
    expect(await boots((byPerson.body.trial as { trial_id: string }).trial_id)).toEqual(['default', 'reader']);
  });

  test('the runner boots the agent the job keeps for `default`, in the job\'s own workspace only', () => {
    expect(bootedAgent('default', { default_agent: 'reader' }, true)).toBe('reader');
    expect(bootedAgent('default', { default_agent: 'reader' }, false)).toBe('default');
    expect(bootedAgent('default', null, true)).toBe('default');
    expect(bootedAgent('drafter', { default_agent: 'reader' }, true)).toBe('drafter');
  });
});

describe('a workspace that started closed: an eval route reads what is shared', () => {
  test('the suites, the task, its files and its results stay hidden, and no job runs it, until its folder is shared', async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    const listed = async (who: Workspace) => {
      const r = await get(who, `/tasks?path=${encodeURIComponent(TASK)}`);
      expect(r.status).toBe(200);
      return r.body.tasks as Array<{ task_id: string }>;
    };
    const suites = async (who: Workspace) => ((await get(who, '')).body.suites as Array<{ name: string }>).map((suite) => suite.name);
    const id = (await listed(w))[0]!.task_id;
    const statuses = async () => [
      (await get(as, `/tasks/${id}`)).status,
      (await get(as, `/tasks/${id}/file?path=instruction.md`)).status,
      (await get(as, `/tasks/${id}/results`)).status,
    ];
    const done = await endedJob(w, 'reader');
    const instruction = async () => (await get(as, `/jobs/${done.job}/trials/${done.trial}`)).body.instruction;
    const trials = async () => ((await get(as, `/jobs/${done.job}/trials`)).body.trials as unknown[]).length;
    const compared = async () => (await get(as, `/compare?jobs=${done.job},${done.job}`)).body.rows as unknown[];

    // As a path that holds no task.
    const none = await get(as, `/tasks?path=${encodeURIComponent(TASK)}`);
    const missing = await get(as, '/tasks?path=evals%2Ftasks%2Fnobody');
    expect([none.status, none.body.error]).toEqual([missing.status, missing.body.error]);
    expect(JSON.stringify(none.body).replaceAll(TASK, 'evals/tasks/nobody')).toBe(JSON.stringify(missing.body));
    expect(await statuses()).toEqual([404, 404, 404]);
    expect(await suites(as)).toEqual([]);
    expect(await suites(w)).toEqual(['smoke', 'nightly']);
    // A trial of a hidden task is not found, as the task is not.
    expect([await trials(), await compared()]).toEqual([0, []]);
    for (const path of ['', '/file?path=result.json']) expect([path, (await get(as, `/jobs/${done.job}/trials/${done.trial}${path}`)).status]).toEqual([path, 404]);
    for (const [path, status, error] of [['/jobs', 422, 'eval_invalid'], [`/jobs/${done.job}/rerun`, 403, 'eval_forbidden'], [`/jobs/${done.job}/trials/${done.trial}/retry`, 404, 'eval_not_found'], [`/jobs/${done.job}/trials/${done.trial}/cancel`, 404, 'eval_not_found']] as const) {
      const r = await post(as, path, path === '/jobs' ? jobWith('reader') : {});
      expect([path, r.status, r.body.error]).toEqual([path, status, error]);
    }
    expect(await jobsOf(w)).toBe(1);

    await storeGrant(w, 'config', '/Config/evals', { type: 'user', id: runner.userId }, 'read');
    expect((await listed(as)).length).toBe(1);
    expect(await statuses()).toEqual([200, 200, 200]);
    expect(await instruction()).toBe('A synthetic instruction.');
    expect([await trials(), (await compared()).length]).toEqual([1, 1]);
    expect(await suites(as)).toEqual([]);
    expect((await post(as, '/jobs', jobWith('reader'))).status).toBe(201);
    await storeGrant(w, 'config', '/Config', { type: 'user', id: runner.userId }, 'read');
    expect(await suites(as)).toEqual(['smoke', 'nightly']);
  });

  test('a task folder nobody shared says nothing of itself when its files are broken: not its name, not what is wrong, in a list, a dry run or a job', async () => {
    const BROKEN = 'evals/tasks/synthetic-private';
    const closed = await workspaceAt('unseeded', { ...FILES, [`${BROKEN}/task.toml`]: 'version = "1.0"\n\n[[steps]]\nname = "synthetic-secret-step"\n', [`${BROKEN}/tests/test.sh`]: '#!/bin/sh\n' });
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    for (const task of [TASK, SEPARATE]) await storeGrant(w, 'config', `/Config/${task}`, { type: 'user', id: runner.userId }, 'read');
    const all = { config: { tasks: [{ path: 'evals/tasks' }], agents: [{ name: 'reader' }] } };
    const theOwner = await get(w, '/tasks?path=evals%2Ftasks');
    expect(theOwner.status).toBe(422);
    expect(JSON.stringify(theOwner.body)).toContain('synthetic-private');

    const listed = await get(as, '/tasks?path=evals%2Ftasks');
    expect(listed.status).toBe(200);
    expect((listed.body.tasks as Array<{ name: string }>).map((task) => task.name)).toEqual(['answer', 'separate']);
    const started = [await post(as, '/jobs', { ...all, dry_run: true }), await post(as, '/jobs', all)];
    expect(started.map((r) => [r.status, r.body.error])).toEqual(Array(2).fill([403, 'eval_forbidden']));
    const only = await get(as, `/tasks?path=${encodeURIComponent(BROKEN)}`);
    expect([only.status, JSON.stringify(only.body).includes('no task found')]).toEqual([422, true]);
    for (const answer of [listed, ...started, only]) expect(JSON.stringify(answer.body).replaceAll(`${BROKEN}: no task found`, '')).not.toContain('synthetic-');
  });

  test('a guess of a name in a folder nobody shared changes no answer: a job names the tasks it may read, or is refused', async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    await storeGrant(w, 'config', `/Config/${TASK}`, { type: 'user', id: runner.userId }, 'read');
    const plan = async (who: Workspace, source: Record<string, unknown>) => {
      const r = await post(who, '/jobs', { config: { tasks: [{ path: 'evals/tasks', ...source }], agents: [{ name: 'reader' }] }, dry_run: true });
      return [r.status, r.body.error, r.body.message];
    };
    // `separate` is hidden, `nobody` is no task.
    const refused = await plan(as, {});
    expect(refused.slice(0, 2)).toEqual([403, 'eval_forbidden']);
    expect(String(refused[2])).toContain('evals/tasks');
    for (const source of [{ task_names: ['separate'] }, { task_names: ['nobody'] }, { task_names: ['s*'] }, { task_names: ['x*'] }, { task_names: ['answer', 'separate'] }, { task_names: ['answer', 'nobody'] }, { exclude_task_names: ['separate'] }, { exclude_task_names: ['nobody'] }, { n_tasks: 1 }]) {
      expect([source, await plan(as, source)]).toEqual([source, refused]);
    }
    expect((await plan(as, { task_names: ['answer'] }))[0]).toBe(200);
    // A path that holds only hidden tasks answers as one that holds none.
    const only = async (path: string) => (await plan(as, { path })).map((value) => String(value).replaceAll(path, '<path>'));
    expect(await only(SEPARATE)).toEqual(await only('evals/tasks/nobody'));
    expect((await plan(w, { task_names: ['separate'] }))[0]).toBe(200);
  });

  test('a suite left out of the list is not found by name, and a README of a folder nobody shared is not served', async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    const byName = async (suite: string) => {
      const answers = [await get(as, `/tasks?suite=${suite}`), await post(as, '/jobs', { suite, dry_run: true }), await post(as, '/jobs', { suite })];
      return answers.map((r) => [r.status, r.body.error]);
    };
    const notFound = Array(3).fill([404, 'eval_not_found']);
    const readme = async (who: Workspace, path: string) => (await get(who, `/tasks?path=${encodeURIComponent(path)}`)).body.readme;

    // The tasks are shared, the manifest is not: a suite it declares reads as one it does not.
    for (const task of [TASK, SEPARATE]) await storeGrant(w, 'config', `/Config/${task}`, { type: 'user', id: runner.userId }, 'read');
    expect(await byName('smoke')).toEqual(notFound);
    expect(await byName('nobody')).toEqual(notFound);
    expect(await readme(w, 'evals')).toBe('# What the hidden folder holds\n');
    expect(await readme(as, 'evals')).toBeNull();
    expect(await readme(as, TASK)).toBe('# Synthetic task\n');

    // The manifest is shared: its own suite runs; the one whose file is not shared stays hidden.
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: runner.userId }, 'read');
    expect((await byName('smoke')).map(([status]) => status)).toEqual([200, 200, 201]);
    expect(await byName('nightly')).toEqual(notFound);
    await storeGrant(w, 'config', '/Config/evals/nightly.yaml', { type: 'user', id: runner.userId }, 'read');
    expect((await byName('nightly')).map(([status]) => status)).toEqual([200, 200, 201]);
  });
});

describe("a job's config goes with the file it is read from", () => {
  type Job = { job_id: string; suite: string | null; config: { tasks: Array<{ path?: string }>; n_attempts: number; agents: Array<{ name: string }> }; config_withheld?: boolean; stats: { agents: Array<{ source: string | null }> } };

  test("the job of a suite whose file is closed keeps its agents and scores, without the suite's text; a share of that file opens it; a sent config loses the closed task folders", async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, runner, as } = await withRunner(closed);
    const start = async (body: Record<string, unknown>) => {
      const r = await post(w, '/jobs', body);
      expect(r.status).toBe(201);
      expect(r.body.job).not.toHaveProperty('config_withheld');
      return (r.body.job as Job).job_id;
    };
    const ids = { smoke: await start({ suite: 'smoke' }), nightly: await start({ suite: 'nightly' }), sent: await start({ config: { tasks: [{ path: TASK }, { path: SEPARATE }], agents: [{ name: 'reader' }], n_attempts: 2 } }) };
    // A job made before the suite's file was stored: it is read from kortix.yaml at the job's commit.
    const older = (await endedJob(w, 'reader')).job;
    await db.update(evalJobs).set({ suite: 'smoke', config: EvalJobConfigSchema.parse({ tasks: [{ path: TASK }], n_attempts: 3 }) }).where(eq(evalJobs.jobId, older));
    const share = (path: string) => storeGrant(w, 'config', path, { type: 'user', id: runner.userId }, 'read');
    const seen = async (who: Workspace) => {
      const listed = new Map(((await get(who, '/jobs')).body.jobs as Job[]).map((job) => [job.job_id, job]));
      const of = async (id: string) => {
        const job = (await get(who, `/jobs/${id}`)).body.job as Job;
        expect(listed.get(id)).toEqual(job);
        return [job.config.tasks.map((task) => task.path), job.config.n_attempts, job.config.agents.map((agent) => agent.name), job.config_withheld ?? false];
      };
      return { smoke: await of(ids.smoke), nightly: await of(ids.nightly), sent: await of(ids.sent), older: await of(older) };
    };
    const withheld = [[], 1, ['reader'], true];
    const whole = { smoke: [[TASK], 1, ['reader'], false], nightly: [[TASK], 1, ['reader'], false], sent: [[TASK, SEPARATE], 2, ['reader'], false], older: [[TASK], 3, ['oracle'], false] };
    expect(await seen(w)).toEqual(whole);
    expect(await seen(as)).toEqual({ smoke: withheld, nightly: withheld, sent: [[], 2, ['reader'], true], older: [[], 1, ['oracle'], true] });

    await share(`/Config/${TASK}`);
    await share('/Config/kortix.yaml');
    expect(await seen(as)).toEqual({ ...whole, nightly: withheld, sent: [[TASK], 2, ['reader'], true] });
    await share('/Config/evals/nightly.yaml');
    expect((await seen(as)).nightly).toEqual(whole.nightly);
    await share('/Config');
    expect(await seen(as)).toEqual(whole);
  });

  test("a job that does not keep its suite's file is judged by the one its commit declares; one that commit does not declare keeps its suite", async () => {
    const SUITE = 'skills/closed/evals/suite.yaml';
    const skill = { 'skills/closed/SKILL.md': '---\nname: closed\ndescription: synthetic\n---\n\n# closed\n', [SUITE]: FILES['evals/nightly.yaml']! };
    const { w, as } = await withRunner(await workspaceAt('off', { ...FILES, 'kortix.yaml': `${FILES['kortix.yaml']}  checks:\n    config: ${SUITE}\nskills:\n  closed: skills/closed\n`, ...skill }));
    const start = async (suite: string, change: Partial<typeof evalJobs.$inferInsert> = {}) => {
      const id = ((await post(w, '/jobs', { suite })).body.job as Job).job_id;
      await db.update(evalJobs).set({ ...change, startedBy: sql`${evalJobs.startedBy} - 'suite_file'` }).where(eq(evalJobs.jobId, id));
      return id;
    };
    const ids = [await start('checks'), await start('nightly'), await start('smoke'), await start('smoke', { suite: 'gone' })];
    const seen = async (who: Workspace) => {
      const listed = new Map(((await get(who, '/jobs')).body.jobs as Job[]).map((job) => [job.job_id, job]));
      return Promise.all(
        ids.map(async (id) => {
          const job = (await get(who, `/jobs/${id}`)).body.job as Job;
          expect(listed.get(id)).toEqual(job);
          return job.config_withheld ?? false;
        }),
      );
    };
    expect([await seen(w), await seen(as)]).toEqual([[false, false, false, false], [false, false, false, true]]);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'closed', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect([await seen(w), await seen(as)]).toEqual([[false, false, false, false], [true, false, false, true]]);
  });

  test('a job is judged by the version it read: a skill closed there keeps its suite after it is renamed; a version nobody can read keeps every suite', async () => {
    const SUITE = (slug: string) => `skills/${slug}/evals/suite.yaml`;
    const manifest = (slug: string) => `${FILES['kortix.yaml']}  checks:\n    config: ${SUITE(slug)}\nskills:\n  ${slug}: skills/${slug}\n`;
    const skill = (slug: string) => ({ [`skills/${slug}/SKILL.md`]: `---\nname: ${slug}\ndescription: synthetic\n---\n\n# ${slug}\n`, [SUITE(slug)]: FILES['evals/nightly.yaml']! });
    const { w, as } = await withRunner(await workspaceAt('off', { ...FILES, 'kortix.yaml': manifest('closed'), ...skill('closed') }));
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'closed', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    const start = async (suite: string) => ((await post(w, '/jobs', { suite })).body.job as Job).job_id;
    const withheld = async (who: Workspace) => {
      const listed = new Map(((await get(who, '/jobs')).body.jobs as Job[]).map((job) => [job.job_id, job]));
      return async (id: string) => {
        const job = (await get(who, `/jobs/${id}`)).body.job as Job;
        expect(listed.get(id)).toEqual(job);
        return [job.config_withheld ?? false, job.config.tasks.length];
      };
    };
    const before = { checks: await start('checks'), nightly: await start('nightly') };
    const first = await withheld(as);
    expect([await first(before.checks), await first(before.nightly)]).toEqual([[true, 0], [false, 1]]);

    const saved = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: the skill is renamed',
      files: Object.entries({ 'kortix.yaml': manifest('open'), ...skill('open') }).map(([path, content]) => ({ path, content })),
      removes: Object.keys(skill('closed')),
    });
    expect(saved.status).toBe(200);
    const after = await start('checks');
    const unread = await start('nightly');
    await db.update(evalJobs).set({ commitSha: 'f'.repeat(40) }).where(eq(evalJobs.jobId, unread));
    const now = await withheld(as);
    expect([await now(before.checks), await now(before.nightly), await now(after), await now(unread)]).toEqual([[true, 0], [false, 1], [false, 1], [true, 0]]);
    const owner = await withheld(w);
    for (const id of [before.checks, before.nightly, after, unread]) expect(await owner(id)).toEqual([false, 1]);
  });

  test('the scores name no closed task folder; a rerun keeps which file its suite is in', async () => {
    const closed = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(closed.projectId))!, { general: 'none' });
    const { w, as } = await withRunner(closed);
    const started = await post(w, '/jobs', { suite: 'nightly' });
    const id = (started.body.job as Job).job_id;
    const agent = { agent: 'reader', model: null, source: TASK };
    await db.update(evalJobs).set({ status: 'completed', stats: sql`jsonb_set(${evalJobs.stats}, '{agents}', ${JSON.stringify([agent])}::jsonb)` }).where(eq(evalJobs.jobId, id));
    await db.update(evalTrials).set({ status: 'completed' }).where(eq(evalTrials.jobId, id));
    const sources = async (who: Workspace) => ((await get(who, '/jobs')).body.jobs as Job[]).find((job) => job.job_id === id)!.stats.agents.map((row) => row.source);
    expect([await sources(w), await sources(as)]).toEqual([[TASK], [null]]);
    const rerun = await post(w, `/jobs/${id}/rerun`);
    expect(rerun.status).toBe(201);
    const [row] = await db.select({ startedBy: evalJobs.startedBy }).from(evalJobs).where(eq(evalJobs.jobId, (rerun.body.job as Job).job_id));
    expect(row!.startedBy).toMatchObject({ suite_file: 'evals/nightly.yaml' });
  });
});

describe('a workspace switched on later: a person whose role does not read files', () => {
  test('keeps the trials they list today, without what the task says: no instruction, no file and no error text; a share of the task opens them', async () => {
    const starts = ROLE.filter((action) => action !== 'project.file.read');
    const { w, runner, as } = await withRunner(await workspaceAt('seeded', FILES), ['reader'], starts);
    const done = await endedJob(w, 'reader');
    const files = spyOn(evalStorage, 'listEvalFiles').mockResolvedValue([{ path: 'agent/session-log.json', size: 1 }]);
    const read = spyOn(evalStorage, 'readEvalFile').mockImplementation(async () => new Response('the synthetic session log'));
    try {
      const trial = `/jobs/${done.job}/trials/${done.trial}`;
      const log = `${trial}/file?path=agent/session-log.json`;
      // An error quotes the task: the output of its setup.sh, or its healthcheck command.
      const failed = { exception_type: 'StepSetupError', exception_message: 'setup.sh exited 1: synthetic task text', occurred_at: new Date().toISOString(), policy: errorPolicyFor('StepSetupError') };
      await db.update(evalTrials).set({ status: 'errored', exception: failed }).where(eq(evalTrials.trialId, done.trial));
      type Trial = { exception: { exception_type: string; exception_message: string } };
      const errorsOf = async (who: Workspace) => [((await get(who, `/jobs/${done.job}/trials`)).body.trials as Trial[]), [(await get(who, trial)).body.trial as Trial]].map((rows) => rows.map((row) => [row.exception.exception_type, row.exception.exception_message]));
      const withheld = [['StepSetupError', 'Not shown: the folder of this task is not shared with you.']];
      const whole = [['StepSetupError', failed.exception_message]];
      expect([await errorsOf(w), await errorsOf(as)]).toEqual([[whole, whole], [withheld, withheld]]);
      const closed = await get(as, trial);
      expect([closed.status, closed.body.instruction, closed.body.files]).toEqual([200, null, []]);
      expect((await get(as, log)).status).toBe(404);
      expect((await get(w, log)).status).toBe(200);
      await storeGrant(w, 'config', `/Config/${TASK}`, { type: 'user', id: runner.userId }, 'read');
      expect((await get(as, trial)).body.files).toEqual([{ path: 'agent/session-log.json', size: 1 }]);
      expect(await errorsOf(as)).toEqual([whole, whole]);
      expect((await get(as, log)).status).toBe(200);
    } finally {
      files.mockRestore();
      read.mockRestore();
    }
  });

  test('starts a job only on a task shared with them; flag off, on any task, as before', async () => {
    const starts = ROLE.filter((action) => action !== 'project.file.read');
    const off = await withRunner(await workspaceAt('off', FILES), ['reader'], starts);
    expect((await post(off.as, '/jobs', { suite: 'smoke' })).status).toBe(201);

    const { w, runner, as } = await withRunner(await workspaceAt('seeded', FILES), ['reader'], starts);
    const done = await endedJob(w, 'reader');
    for (const [path, body] of [['/jobs', jobWith('reader')], ['/jobs', { ...jobWith('reader'), dry_run: true }], [`/jobs/${done.job}/rerun`, {}], [`/jobs/${done.job}/trials/${done.trial}/retry`, {}]] as const) {
      const r = await post(as, path, body);
      // The folder is hidden from them: a path they name answers as a missing one.
      expect([path, r.status, r.body.error]).toEqual([path, ...(path === '/jobs' ? [422, 'eval_invalid'] : [403, 'eval_forbidden'])]);
    }
    expect(await jobsOf(w)).toBe(1);
    await storeGrant(w, 'config', `/Config/${TASK}`, { type: 'user', id: runner.userId }, 'read');
    expect((await post(as, '/jobs', jobWith('reader'))).status).toBe(201);
  });
});
