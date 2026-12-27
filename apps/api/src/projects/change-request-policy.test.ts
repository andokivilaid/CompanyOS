import { describe, expect, test } from 'bun:test';
import { KORTIX_JSON_SCHEMA } from '@kortix/manifest-schema';
import {
  MANIFEST_SECTION_ACTIONS,
  MANIFEST_WRITE_ACTIONS,
  UNLISTED_SECTION_ACTION,
  agentsChangedByConfig,
  bytesOutsideSectionsChanged,
  ownFileAgents,
  refusesSelfMerge,
  requiredManifestActions,
  resolveChangeRequestBase,
  resolveChangeRequestOrigin,
  secretMergeRefusal,
} from './change-request-policy';

const SESSION = 'sess-a';
const OTHER = 'sess-b';

describe('resolveChangeRequestBase', () => {
  const base = { requested: null, sessionBase: null, projectDefault: 'main', actorIsSession: true };

  test('a session started from dev proposes into dev, not the project default', () => {
    // The reported bug, exactly: a `dev` session produced a CR into `main`.
    const out = resolveChangeRequestBase({ ...base, sessionBase: 'dev' });
    expect(out).toEqual({ ok: true, baseRef: 'dev' });
  });

  test('falls back to the project default when the session has no base', () => {
    expect(resolveChangeRequestBase(base)).toEqual({ ok: true, baseRef: 'main' });
  });

  test('a CR with no session at all uses the project default', () => {
    const out = resolveChangeRequestBase({ ...base, actorIsSession: false });
    expect(out).toEqual({ ok: true, baseRef: 'main' });
  });

  test('an agent may NOT retarget its change request at another branch', () => {
    const out = resolveChangeRequestBase({ ...base, sessionBase: 'dev', requested: 'main' });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.code).toBe('CR_BASE_NOT_SESSION_BASE');
    // The message must name both branches so the agent can explain itself.
    expect(out.error).toContain('dev');
    expect(out.error).toContain('main');
  });

  test('an agent restating its own base is accepted, not refused', () => {
    // The CLI and the dashboard both send base_ref explicitly; echoing the
    // correct value must not be an error.
    const out = resolveChangeRequestBase({ ...base, sessionBase: 'dev', requested: 'dev' });
    expect(out).toEqual({ ok: true, baseRef: 'dev' });
  });

  test('a PERSON may retarget — choosing where work lands is a review decision', () => {
    const out = resolveChangeRequestBase({
      ...base,
      sessionBase: 'dev',
      requested: 'release/1.2',
      actorIsSession: false,
    });
    expect(out).toEqual({ ok: true, baseRef: 'release/1.2' });
  });

  test('a person with no session context keeps an explicit base', () => {
    const out = resolveChangeRequestBase({
      ...base,
      requested: 'release/1.2',
      actorIsSession: false,
    });
    expect(out).toEqual({ ok: true, baseRef: 'release/1.2' });
  });

  test('an agent on a project whose default IS the session base is unaffected', () => {
    const out = resolveChangeRequestBase({ ...base, sessionBase: 'main', requested: 'main' });
    expect(out).toEqual({ ok: true, baseRef: 'main' });
  });
});

describe('refusesSelfMerge', () => {
  test('an ungoverned session may not merge the change request it opened', () => {
    expect(refusesSelfMerge({ actingSessionId: SESSION, originSessionId: SESSION, hasExplicitMergeGrant: false })).toBe(true);
  });

  test('an explicitly granted session may merge the change request it opened', () => {
    expect(refusesSelfMerge({ actingSessionId: SESSION, originSessionId: SESSION, hasExplicitMergeGrant: true })).toBe(false);
  });

  test('a session MAY merge a change request opened by someone else', () => {
    expect(refusesSelfMerge({ actingSessionId: SESSION, originSessionId: OTHER, hasExplicitMergeGrant: false })).toBe(false);
  });

  test('a session may merge a change request a PERSON opened', () => {
    expect(refusesSelfMerge({ actingSessionId: SESSION, originSessionId: null, hasExplicitMergeGrant: false })).toBe(false);
  });

  test('a person is never refused', () => {
    expect(refusesSelfMerge({ actingSessionId: null, originSessionId: SESSION, hasExplicitMergeGrant: false })).toBe(false);
    expect(refusesSelfMerge({ actingSessionId: null, originSessionId: null, hasExplicitMergeGrant: false })).toBe(false);
  });

  test('two null ids are not treated as a match', () => {
    // Guards the obvious `a === b` bug: without the truthiness check, a person
    // merging a person-opened CR would be refused.
    expect(refusesSelfMerge({ actingSessionId: null, originSessionId: null, hasExplicitMergeGrant: false })).toBe(false);
  });
});

describe('resolveChangeRequestOrigin', () => {
  test('binds an omitted session_id to the authenticated session', () => {
    expect(resolveChangeRequestOrigin({ actorIsSession: true, actingSessionId: SESSION, requestedSessionId: null }))
      .toEqual({ ok: true, originSessionId: SESSION });
  });

  test('rejects a different session_id', () => {
    expect(resolveChangeRequestOrigin({ actorIsSession: true, actingSessionId: SESSION, requestedSessionId: OTHER }))
      .toMatchObject({ ok: false, code: 'CR_SESSION_ID_MISMATCH' });
  });

  test('requires authenticated session identity for an agent principal', () => {
    expect(resolveChangeRequestOrigin({ actorIsSession: true, actingSessionId: null, requestedSessionId: null }))
      .toMatchObject({ ok: false, code: 'CR_SESSION_ID_REQUIRED' });
  });

  test("keeps a person's supplied session origin", () => {
    expect(resolveChangeRequestOrigin({ actorIsSession: false, actingSessionId: null, requestedSessionId: SESSION }))
      .toEqual({ ok: true, originSessionId: SESSION });
  });
});


describe('requiredManifestActions — a merge needs what the direct route asserts', () => {
  const base = 'default_agent: a\nagents:\n  a:\n    kortix_permissions: ["project.read"]\n';
  const withTrigger = `${base}triggers:\n  - slug: hourly\n    type: cron\n    cron: "0 * * * *"\n    prompt: tidy\n    agent: a\n`;

  test('no section changed → nothing extra', () => {
    expect(requiredManifestActions(base, `# a comment\n${base}`)).toEqual([]);
    expect(requiredManifestActions(base, base)).toEqual([]);
    expect(requiredManifestActions(null, null)).toEqual([]);
  });

  test('widening an agent needs project.agent.write', () => {
    expect(requiredManifestActions(base, base.replace('["project.read"]', 'all'))).toEqual(['project.agent.write']);
    expect(requiredManifestActions(base, `${base}  b: {}\n`)).toEqual(['project.agent.write']);
  });

  test('triggers: added → create, edited → update, removed → delete', () => {
    expect(requiredManifestActions(base, withTrigger)).toEqual(['project.trigger.create']);
    expect(requiredManifestActions(withTrigger, withTrigger.replace('prompt: tidy', 'prompt: sweep'))).toEqual([
      'project.trigger.update',
    ]);
    expect(requiredManifestActions(withTrigger, base)).toEqual(['project.trigger.delete']);
  });

  test('a trigger that can hear a capability event also needs that action, as its route asks it', () => {
    const entry = (lines: string[]) => `${base}triggers:\n  - slug: watch\n${lines.map((line) => `    ${line}\n`).join('')}    prompt: look\n    agent: a\n`;
    const merges = entry(['type: change_request']);
    expect(requiredManifestActions(base, merges)).toEqual(['project.trigger.create', 'project.gitops.read']);
    expect(requiredManifestActions(base, entry(['type: log', 'events: [change_request.*]']))).toEqual(['project.trigger.create', 'project.gitops.read']);
    expect(requiredManifestActions(base, entry(['type: log', 'events: handler.failed']))).toEqual(['project.trigger.create', 'project.trigger.read']);
    expect(requiredManifestActions(base, entry(['type: log', 'events: ["*"]']))).toEqual([
      'project.trigger.create',
      'project.gitops.read',
      'project.trigger.read',
    ]);
    // The `on:` form reads as the flat form.
    expect(requiredManifestActions(base, entry(['on: { event: handler.failed }']))).toEqual(['project.trigger.create', 'project.trigger.read']);
    // An edit of a merge trigger asks it again; a removal does not.
    expect(requiredManifestActions(merges, merges.replace('prompt: look', 'prompt: sweep'))).toEqual(['project.trigger.update', 'project.gitops.read']);
    expect(requiredManifestActions(merges, base)).toEqual(['project.trigger.delete']);
    // A trigger that cannot hear one asks nothing more; one whose source cannot be read asks every one.
    expect(requiredManifestActions(base, entry(['type: log', 'events: [lead.*]']))).toEqual(['project.trigger.create']);
    expect(requiredManifestActions(base, entry(['type: log']))).toEqual(['project.trigger.create', 'project.gitops.read', 'project.trigger.read']);
  });

  test('an edit of only delivery-safe fields asks project.trigger.update alone, as PATCH does; turning a trigger on asks the capability actions', () => {
    // A `log *` trigger: it can hear both capability events.
    const entry = (lines: string[]) =>
      `${base}triggers:\n  - slug: watch\n    type: log\n    events: ["*"]\n${lines.map((line) => `    ${line}\n`).join('')}    prompt: look\n    agent: a\n`;
    const watch = entry([]);
    const update = ['project.trigger.update'];
    const capabilities = ['project.trigger.update', 'project.gitops.read', 'project.trigger.read'];
    for (const lines of [
      ['enabled: false'],
      ['name: Renamed watch'],
      ['timezone: Europe/Berlin'],
      ['max_runs_per_hour: 5'],
      ['max_runs_per_day: 20'],
      ['hard_run_caps: true'],
      ['enabled: false', 'name: Renamed watch', 'max_runs_per_hour: 5', 'max_runs_per_day: 20'],
    ]) {
      expect(requiredManifestActions(watch, entry(lines)), lines.join(', ')).toEqual(update);
    }
    // A renamed or disabled merge trigger, and a field change on a trigger that is already off.
    const merges = `${base}triggers:\n  - slug: merged\n    type: change_request\n    prompt: look\n    agent: a\n`;
    expect(requiredManifestActions(merges, merges.replace('    prompt: look\n', '    enabled: false\n    prompt: look\n'))).toEqual(update);
    expect(requiredManifestActions(entry(['enabled: false']), entry(['enabled: false', 'max_runs_per_hour: 5']))).toEqual(update);
    // Turning a trigger back on resumes delivery: false → true, and false → absent (absent is on).
    expect(requiredManifestActions(entry(['enabled: false']), entry(['enabled: true']))).toEqual(capabilities);
    expect(requiredManifestActions(entry(['enabled: false']), watch)).toEqual(capabilities);
    // Every spelling of off the trigger parser reads is off.
    expect(requiredManifestActions(entry(['enabled: "off"']), watch)).toEqual(capabilities);
    expect(requiredManifestActions(entry(['enabled: 0']), entry(['enabled: "yes"']))).toEqual(capabilities);
    // A delivery-safe field together with any other change asks the capability actions.
    expect(requiredManifestActions(watch, entry(['enabled: false']).replace('prompt: look', 'prompt: sweep'))).toEqual(capabilities);
    expect(requiredManifestActions(watch, entry(['name: Renamed watch']).replace('    agent: a\n', '    agent: b\n'))).toEqual(capabilities);
  });

  test('switching default_agent needs project.agent.write', () => {
    const two = `${base}  b: {}\n`;
    expect(requiredManifestActions(two, two.replace('default_agent: a', 'default_agent: b'))).toEqual([
      'project.agent.write',
    ]);
  });

  test('key order and formatting do not count', () => {
    const reordered = 'agents:\n  a:\n    kortix_permissions: ["project.read"]\ndefault_agent: a\n';
    expect(requiredManifestActions(base, reordered)).toEqual([]);
  });

  test('a side that does not parse needs every manifest-write permission (fail closed)', () => {
    expect(requiredManifestActions(base, 'agents: [unclosed')).toEqual([...MANIFEST_WRITE_ACTIONS]);
    expect(MANIFEST_WRITE_ACTIONS).toContain('project.connector.write');
  });

  test('connectors: added, changed or removed → project.connector.write', () => {
    const desk = '  - slug: desk\n    provider: mcp\n    url: https://desk.example.test/mcp\n';
    const withDesk = `${base}connectors:\n${desk}`;
    expect(requiredManifestActions(base, withDesk)).toEqual(['project.connector.write']);
    expect(requiredManifestActions(withDesk, withDesk.replace('/mcp', '/v2/mcp'))).toEqual(['project.connector.write']);
    expect(requiredManifestActions(withDesk, base)).toEqual(['project.connector.write']);
    expect(requiredManifestActions(withDesk, `# a comment\n${withDesk}`)).toEqual([]);
  });

  test('workspace connector rules (policies, policy) → project.connector.write', () => {
    expect(requiredManifestActions(base, `${base}policies:\n  - match: send_*\n    action: block\n`)).toEqual([
      'project.connector.write',
    ]);
    expect(requiredManifestActions(base, `${base}policy:\n  default_mode: ask\n`)).toEqual(['project.connector.write']);
  });

  test("an environment or an agent's environment → project.sandbox.write: it can change what a sandbox reaches", () => {
    const envs = 'environments:\n  locked:\n    network: { allow: [] }\n  open: {}\n';
    expect(requiredManifestActions(base, `${base}${envs}`)).toEqual(['project.sandbox.write']);
    expect(requiredManifestActions(`${base}${envs}`, `${base}${envs.replace('allow: []', 'allow: [example.com]')}`)).toEqual(['project.sandbox.write']);
    expect(requiredManifestActions(`${base}${envs}`, `${base}${envs}default_environment: open\n`)).toEqual(['project.sandbox.write']);
    const pinned = base.replace('    kortix_permissions: ["project.read"]\n', '    kortix_permissions: ["project.read"]\n    environment: locked\n');
    expect(requiredManifestActions(`${pinned}${envs}`, `${pinned.replace('environment: locked', 'environment: open')}${envs}`)).toEqual([
      'project.agent.write',
      'project.sandbox.write',
    ]);
  });

  test("an agent's policy_sets → project.agent.write and project.connector.write, as on the direct agent routes", () => {
    const withSets = base.replace('    kortix_permissions: ["project.read"]\n', '    kortix_permissions: ["project.read"]\n    policy_sets: { gmail: read_only }\n');
    expect(requiredManifestActions(base, withSets)).toEqual(['project.agent.write', 'project.connector.write']);
    expect(requiredManifestActions(withSets, withSets.replace('read_only', 'everything'))).toEqual([
      'project.agent.write',
      'project.connector.write',
    ]);
    // Removing an agent that runs under a set removes the set.
    expect(requiredManifestActions(`${withSets}  b: {}\n`, 'default_agent: b\nagents:\n  b: {}\n')).toContain('project.connector.write');
    // Any other agent edit stays agent.write only.
    expect(requiredManifestActions(withSets, withSets.replace('["project.read"]', 'all'))).toEqual(['project.agent.write']);
  });

  test('apps → project.app.write; skills → project.skill.write', () => {
    expect(requiredManifestActions(base, `${base}apps:\n  site:\n    always_on: true\n`)).toEqual(['project.app.write']);
    expect(requiredManifestActions(base, `${base}skills:\n  triage: skills/triage\n`)).toEqual(['project.skill.write']);
    // Removing a registered skill also asks project.agent.write, as DELETE /skills does.
    expect(requiredManifestActions(`${base}skills:\n  triage: skills/triage\n`, base)).toEqual([
      'project.agent.write',
      'project.skill.write',
    ]);
    expect(MANIFEST_WRITE_ACTIONS).toEqual(expect.arrayContaining(['project.app.write', 'project.skill.write']));
  });

  test('sandbox → sandbox.write; tools and extensions → agent.write; project → settings.write; env → secret.write', () => {
    expect(requiredManifestActions(base, `${base}sandbox:\n  default: big\n`)).toEqual(['project.sandbox.write']);
    expect(requiredManifestActions(base, `${base}tools:\n  lookup: tools/lookup.ts\n`)).toEqual(['project.agent.write']);
    expect(requiredManifestActions(base, `${base}project:\n  name: renamed\n`)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(base, `${base}env:\n  optional: [ORDERS_API_KEY]\n`)).toEqual(['project.secret.write']);
  });

  test('config validator add, edit and removal keep settings-write authorization', () => {
    const first = `${base}config_validator: scripts/check.ts\n`;
    const changed = `${base}config_validator: scripts/other.ts\n`;
    for (const [before, after] of [[base, first], [first, changed], [first, base]]) {
      expect(requiredManifestActions(before, after)).toEqual(['project.settings.write']);
    }
    expect(requiredManifestActions(first, first)).toEqual([]);
  });

  test('every top-level kortix.yaml key has a row; a key without one needs project.settings.write', () => {
    const rows = new Set(MANIFEST_SECTION_ACTIONS.map(([section]) => section));
    const keys = Object.keys((KORTIX_JSON_SCHEMA as { properties: Record<string, unknown> }).properties);
    expect(keys.length).toBeGreaterThan(10);
    expect(keys.filter((key) => key !== 'triggers' && !rows.has(key))).toEqual([]);
    expect(requiredManifestActions(base, `${base}some_future_key: 1\n`)).toEqual([UNLISTED_SECTION_ACTION]);
    for (const [, action] of MANIFEST_SECTION_ACTIONS) expect(MANIFEST_WRITE_ACTIONS as readonly string[]).toContain(action);
  });

  test('one change touching agents and connectors needs both', () => {
    const changed = `${base.replace('["project.read"]', 'all')}connectors:\n  - slug: desk\n    provider: mcp\n    url: https://desk.example.test/mcp\n`;
    expect(requiredManifestActions(base, changed)).toEqual(['project.agent.write', 'project.connector.write']);
  });

  test('adding or removing only the agent folder entry of `imports` is an agent write; any other imports change is a settings write', () => {
    const root = 'skills:\n  triage: skills/triage\n';
    const one = `${root}imports:\n  - team/shared.yaml\n`;
    // The first agent file adds `agents/`, the last one removes it (path_access on).
    expect(requiredManifestActions(root, `${root}imports:\n  - agents/\n`)).toEqual(['project.agent.write']);
    expect(requiredManifestActions(`${root}imports:\n  - agents/\n`, root)).toEqual(['project.agent.write']);
    expect(requiredManifestActions(one, `${root}imports:\n  - team/shared.yaml\n  - agents/\n`)).toEqual(['project.agent.write']);
    // Beside a manifest in a folder, the entry is that folder's `agents/`.
    expect(requiredManifestActions(root, `${root}imports:\n  - config/agents/\n`, 'config/kortix.yaml')).toEqual(['project.agent.write']);
    expect(requiredManifestActions(root, `${root}imports:\n  - agents/\n`, 'config/kortix.yaml')).toEqual(['project.settings.write']);
    // Anything else: another entry, another spelling, a reorder, or `agents/` with another entry.
    expect(requiredManifestActions(root, one)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(root, `${root}imports:\n  - agents\n`)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(`${root}imports:\n  - a.yaml\n  - agents/\n`, `${root}imports:\n  - agents/\n  - a.yaml\n`)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(root, `${root}imports:\n  - agents/\n  - team/shared.yaml\n`)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(`${root}imports:\n  - agents/\n`, `${root}imports:\n  - agents/\n  - agents/delta.yaml\n`)).toEqual(['project.settings.write']);
  });
});

describe('secretMergeRefusal — a person may override, an agent may not', () => {
  const scan = {
    findings: [{ commit: '1a2b3c4d5e6f', file: 'src/config.ts', line: 2, rule: 'github_token', label: 'GitHub token' }],
    total: 1,
  };
  const input = { crNumber: 7, baseRef: 'main', scan, actorIsPerson: true, allowSecrets: false };

  test('nothing found → merges for everyone', () => {
    expect(secretMergeRefusal({ ...input, scan: { findings: [], total: 0 } })).toBeNull();
    expect(secretMergeRefusal({ ...input, scan: { findings: [], total: 0 }, actorIsPerson: false, allowSecrets: true })).toBeNull();
  });

  test('found, no override → 409 CR_SECRET_DETECTED naming file, line, commit and the fix', () => {
    for (const actorIsPerson of [true, false]) {
      const refusal = secretMergeRefusal({ ...input, actorIsPerson });
      expect(refusal?.status).toBe(409);
      expect(refusal?.body.code).toBe('CR_SECRET_DETECTED');
      expect(refusal?.body.findings).toEqual(scan.findings);
      expect(refusal?.body.error).toContain('src/config.ts:2 (GitHub token, commit 1a2b3c4d5e6f)');
      expect(refusal?.body.remediation).toContain('kortix secrets request <NAME>');
      expect(refusal?.body.remediation).toContain('origin/main');
      expect(refusal?.body.remediation).toContain('kortix cr merge 7 --allow-secrets');
    }
  });

  test('a person overrides → merges', () => {
    expect(secretMergeRefusal({ ...input, allowSecrets: true })).toBeNull();
  });

  test('nothing found but not read in full: a person merges as is; any other principal gets 409 CR_SECRET_SCAN_INCOMPLETE', () => {
    const incomplete = { findings: [], total: 0, unscanned: 'more than 500 commits' };
    expect(secretMergeRefusal({ ...input, scan: incomplete })).toBeNull();
    const refusal = secretMergeRefusal({ ...input, scan: incomplete, actorIsPerson: false });
    expect(refusal?.status).toBe(409);
    expect(refusal?.body.code).toBe('CR_SECRET_SCAN_INCOMPLETE');
    expect(refusal?.body.unscanned).toBe('more than 500 commits');
    expect(refusal?.body.remediation).toContain('ask a person to merge it');
    expect(secretMergeRefusal({ ...input, scan: incomplete, actorIsPerson: false, allowSecrets: true })?.body.code).toBe(
      'CR_SECRET_OVERRIDE_REFUSED',
    );
  });

  test('found and not read in full: a person still needs allow_secrets', () => {
    const both = { ...scan, unscanned: 'a patch over 32 MB' };
    expect(secretMergeRefusal({ ...input, scan: both })?.body.code).toBe('CR_SECRET_DETECTED');
    expect(secretMergeRefusal({ ...input, scan: both, allowSecrets: true })).toBeNull();
  });

  test('an agent session, a service account or a workspace key overrides → 403 CR_SECRET_OVERRIDE_REFUSED', () => {
    const refusal = secretMergeRefusal({ ...input, actorIsPerson: false, allowSecrets: true });
    expect(refusal?.status).toBe(403);
    expect(refusal?.body.code).toBe('CR_SECRET_OVERRIDE_REFUSED');
    expect(refusal?.body.findings).toEqual(scan.findings);
  });
});

describe('agentsChangedByConfig: which agents a config change configures', () => {
  const yaml = (body: string) => body.trim() + '\n';
  const base = yaml(`
default_agent: worker
agents:
  worker: { description: w, prompt_file: agents/worker.md }
  sales: { description: s, prompt_file: ./agents/sales.md }
triggers:
  - { slug: nightly, type: cron, cron: '0 9 * * *', prompt: p, agent: sales }
  - { slug: hourly, type: cron, cron: '0 * * * *', prompt: p }
`);

  test('an agent entry that changes, by name', () => {
    expect(agentsChangedByConfig(base, base.replace('description: s', 'description: s2'), [])).toEqual(['sales']);
    expect(agentsChangedByConfig(base, base, [])).toEqual([]);
  });

  test('a prompt file that changes belongs to its agent', () => {
    expect(agentsChangedByConfig(base, base, ['agents/sales.md'])).toEqual(['sales']);
    expect(agentsChangedByConfig(base, base, ['agents/worker.md', 'README.md'])).toEqual(['worker']);
  });

  test('a changed trigger configures the agent it runs, before and after; no agent = the default agent', () => {
    expect(agentsChangedByConfig(base, base.replace("prompt: p, agent: sales", "prompt: p2, agent: sales"), [])).toEqual(['sales']);
    expect(agentsChangedByConfig(base, base.replace("agent: sales }", "agent: worker }"), [])).toEqual(['sales', 'worker']);
    expect(agentsChangedByConfig(base, base.replace("cron: '0 * * * *', prompt: p }", "cron: '5 * * * *', prompt: p }"), [])).toEqual(['worker']);
  });

  test('a trigger in the on:/run: form configures the agent its run names, never the default agent', () => {
    const runForm = yaml(`
default_agent: worker
agents:
  worker: { skills: none }
  sales: { skills: none }
triggers:
  - { slug: nightly, on: { cron: '0 * * * *' }, run: { agent: sales, prompt: p } }
  - { slug: site, on: { cron: '0 * * * *' }, run: { app: site, path: /hook } }
`);
    expect(agentsChangedByConfig(runForm, runForm.replace('prompt: p }', 'prompt: p2 }'), [])).toEqual(['sales']);
    // An app target runs no agent.
    expect(agentsChangedByConfig(runForm, runForm.replace('path: /hook', 'path: /hook2'), [])).toEqual([]);
    // An `agent` that is not a name may be any agent's.
    expect(agentsChangedByConfig(runForm, runForm.replace('agent: sales', 'agent: [sales]'), [])).toEqual(['*', 'sales']);
  });

  test('an unreadable side fails closed with null', () => {
    expect(agentsChangedByConfig(base, 'agents: [unclosed', [])).toBeNull();
  });

  const registries = yaml(`
default_agent: worker
skills:
  report: skills/report
  shared: skills/shared
tools:
  lookup: tools/lookup.ts
agents:
  worker: { skills: [report, shared], tools: none }
  sales: { skills: [shared] }
`);

  test('a skill or tool file configures each agent that holds it; a tool grant left out holds every tool', () => {
    expect(agentsChangedByConfig(registries, registries, ['skills/report/SKILL.md'])).toEqual(['worker']);
    expect(agentsChangedByConfig(registries, registries, ['skills/shared/SKILL.md'])).toEqual(['sales', 'worker']);
    expect(agentsChangedByConfig(registries, registries, ['tools/lookup.ts'])).toEqual(['sales']);
  });

  test('a changed registry entry configures its holders', () => {
    expect(agentsChangedByConfig(registries, registries.replace('report: skills/report', 'report: skills/report2'), [])).toEqual(['worker']);
  });

  test('a changed default agent, or a config-folder file no registry names, configures every agent', () => {
    expect(agentsChangedByConfig(registries, registries.replace('default_agent: worker', 'default_agent: sales'), [])).toEqual(['*']);
    expect(agentsChangedByConfig(registries, registries, ['skills/unregistered/SKILL.md'])).toEqual(['*']);
    expect(agentsChangedByConfig(registries, registries, ['.agents/notes.md'])).toEqual(['*']);
    // Root instructions reach every agent; so do the other fixed config folders.
    expect(agentsChangedByConfig(registries, registries, ['AGENTS.md'])).toEqual(['*']);
    expect(agentsChangedByConfig(registries, registries, ['CLAUDE.md'])).toEqual(['*']);
    // Also when an agent names it as its prompt file.
    const rootPrompt = base.replace('prompt_file: agents/worker.md', 'prompt_file: AGENTS.md');
    expect(agentsChangedByConfig(rootPrompt, rootPrompt, ['AGENTS.md'])).toContain('*');
    expect(agentsChangedByConfig(registries, registries, ['workflows/ship.md'])).toEqual(['*']);
    // A code file anywhere outside workspace content may be a local tool's import.
    expect(agentsChangedByConfig(registries, registries, ['src/lib/lookup-client.ts'])).toEqual(['*']);
    expect(agentsChangedByConfig(registries, registries, ['apps/site/src/x.ts', 'README.md'])).toEqual([]);
  });

  test('without a local tool or extension module, a code repository\'s own files are not config', () => {
    const plain = yaml(`
agents:
  worker: { skills: none }
`);
    expect(agentsChangedByConfig(plain, plain, ['src/tools/x.ts', 'README.md', 'package.json'])).toEqual([]);
  });

  test('a file only an agent release ships (a skill links to it) configures every agent; without the closure it is nobody\'s', () => {
    const plain = yaml(`
agents:
  worker: { skills: none }
`);
    expect(agentsChangedByConfig(plain, plain, ['docs/brand/voice.md'])).toEqual([]);
    expect(agentsChangedByConfig(plain, plain, ['docs/brand/voice.md'], null, new Set(['docs/brand/voice.md']))).toEqual(['*']);
  });

  test('a file the manifest references by path configures every agent unless an agent entry names it', () => {
    const referenced = yaml(`
environments:
  base: { dockerfile: infra/Dockerfile }
agents:
  worker: { skills: none }
`);
    expect(agentsChangedByConfig(referenced, referenced, ['infra/Dockerfile'])).toEqual(['*']);
  });

  test('an extension in pi\'s object form traces to its module folder and configures each holder', () => {
    const withExt = registries + "extensions:\n  notes: { pi: { source: extensions/notes } }\n";
    const held = withExt.replace('sales: { skills: [shared] }', 'sales: { skills: [shared], extensions: [notes] }');
    expect(agentsChangedByConfig(held, held, ['extensions/notes/index.ts'])).toEqual(['sales']);
  });

  test('any other top-level key that changes (built-in agents, connectors, project) is every agent\'s config', () => {
    expect(agentsChangedByConfig(registries, registries + 'builtin_agents: { mykortix: false }\n', [])).toEqual(['*']);
    expect(agentsChangedByConfig(registries, registries + 'project: { name: renamed }\n', [])).toEqual(['*']);
  });

  test('a change to any rule, a connector\'s or the workspace\'s, is every agent\'s config', () => {
    const withRules = registries + "connectors:\n  kortix: { policies: [] }\npolicies: []\n";
    expect(agentsChangedByConfig(withRules, withRules.replace('kortix: { policies: [] }', "kortix: { policies: [{ match: '@agents', action: always_run }] }"), [])).toEqual(['*']);
    expect(agentsChangedByConfig(withRules, withRules.replace('\npolicies: []', "\npolicies: [{ match: 'kortix.@agents', action: block }]"), [])).toEqual(['*']);
  });
});

describe('requiredManifestActions, origin-aware (path_access on: Drive-style Access Plan A3.1)', () => {
  // The merged manifest: `alpha` is declared in agents/alpha.yaml (its own file), `beta` in kortix.yaml.
  const merged = (alpha: string, beta = '    prompt: b\n', extra = '') => `agents:\n  alpha:\n${alpha}  beta:\n${beta}${extra}`;
  const own = { before: new Set(['alpha']), after: new Set(['alpha']) };
  const base = merged('    prompt: a\n    connectors: [gmail]\n');

  test('an agent declared in its own file takes no section action: its file\'s level decided its entry', () => {
    expect(requiredManifestActions(base, merged('    prompt: changed\n    connectors: [gmail]\n'), 'kortix.yaml', own)).toEqual([]);
    expect(requiredManifestActions(base, merged('    prompt: a\n    connectors: [gmail, slack]\n'), 'kortix.yaml', own)).toEqual([]);
    // Flag off (no origins): today's answer.
    expect(requiredManifestActions(base, merged('    prompt: changed\n    connectors: [gmail]\n'), 'kortix.yaml')).toEqual(['project.agent.write']);
  });

  test('an agent declared elsewhere (the root, or another agent\'s file) still asks project.agent.write', () => {
    expect(requiredManifestActions(base, merged('    prompt: a\n    connectors: [gmail]\n', '    prompt: other\n'), 'kortix.yaml', own)).toEqual(['project.agent.write']);
    // A foreign agent added through alpha's file: its origin is not its own file.
    const foreign = { before: new Set(['alpha']), after: new Set(['alpha']) };
    expect(requiredManifestActions(base, `${base}  gamma:\n    prompt: g\n`, 'kortix.yaml', foreign)).toEqual(['project.agent.write']);
    // An agent that moves out of its own file into the root.
    expect(requiredManifestActions(base, base, 'kortix.yaml', { before: new Set(['alpha']), after: new Set() })).toEqual(['project.agent.write']);
  });

  test('T5: a collection smuggled into an agent file still asks its section action (connectors: project.connector.write)', () => {
    const smuggled = `${base}connectors:\n  gmail:\n    type: composio\n`;
    expect(requiredManifestActions(base, smuggled, 'kortix.yaml', own)).toEqual(['project.connector.write']);
  });

  test('the field actions see every agent: policy_sets asks project.connector.write, environment project.sandbox.write', () => {
    expect(requiredManifestActions(base, merged('    prompt: a\n    connectors: [gmail]\n    policy_sets: { gmail: strict }\n'), 'kortix.yaml', own)).toEqual(['project.connector.write']);
    expect(requiredManifestActions(base, merged('    prompt: a\n    connectors: [gmail]\n    environment: big\n'), 'kortix.yaml', own)).toEqual(['project.sandbox.write']);
  });

  test('PR2a round 2: an inline set edit and an accounts edit ask project.connector.write, as a named set does', () => {
    const inline = (action: string) => `    prompt: a\n    policy_sets:\n      kortix:\n        policies:\n          - { match: "@agents", action: ${action} }\n`;
    expect(requiredManifestActions(merged(inline('block')), merged(inline('always_run')), 'kortix.yaml', own)).toEqual(['project.connector.write']);
    const accounts = (set: string) => `    prompt: a\n    connectors: [gmail]\n    accounts:\n      gmail:\n        - { account: Team, policy_set: ${set} }\n`;
    expect(requiredManifestActions(base, merged(accounts('read_only')), 'kortix.yaml', own)).toEqual(['project.connector.write']);
    expect(requiredManifestActions(merged(accounts('read_only')), merged(accounts('outreach')), 'kortix.yaml', own)).toEqual(['project.connector.write']);
    // Flag off (no origins): the agents section's action as well.
    expect(requiredManifestActions(merged(accounts('read_only')), merged(accounts('outreach')), 'kortix.yaml')).toEqual(['project.agent.write', 'project.connector.write']);
    // A prompt edit beside them asks nothing more.
    expect(requiredManifestActions(merged(accounts('read_only')), merged(accounts('read_only')).replace('prompt: a', 'prompt: b'), 'kortix.yaml', own)).toEqual([]);
  });

  test('a root section still asks its action', () => {
    expect(requiredManifestActions(base, `${base}apps:\n  site: {}\n`, 'kortix.yaml', own)).toEqual(['project.app.write']);
  });

  test('ownFileAgents: an entry whose origin is <agent folder>/<name>.yaml or .yml beside the root', () => {
    const origins = { alpha: 'agents/alpha.yaml', beta: 'kortix.yaml', gamma: 'agents/alpha.yaml', delta: 'agents/delta.yml' };
    expect([...ownFileAgents(origins, 'kortix.yaml')].sort()).toEqual(['alpha', 'delta']);
    expect([...ownFileAgents({ alpha: 'config/agents/alpha.yaml', beta: 'agents/beta.yaml' }, 'config/kortix.yaml')]).toEqual(['alpha']);
    expect([...ownFileAgents(undefined, 'kortix.yaml')]).toEqual([]);
  });
});

describe('bytesOutsideSectionsChanged (AD29, security review 2): bytes no changed section accounts for', () => {
  const root = '# Synthetic root\ndefault_agent: worker\nimports:\n  - agents/\n# the project\nproject:\n  name: Synthetic\n';

  test('a comment, a quote or the formatting of an unchanged section, or of the text before the first: true', () => {
    expect(bytesOutsideSectionsChanged(root, root.replace('# the project', '# edited by a reader'))).toBe(true);
    expect(bytesOutsideSectionsChanged(root, root.replace('# Synthetic root', '# Edited'))).toBe(true);
    expect(bytesOutsideSectionsChanged(root, root.replace('name: Synthetic', "name: 'Synthetic'"))).toBe(true);
    expect(bytesOutsideSectionsChanged(root, root.replace('  - agents/', '    - agents/'))).toBe(true);
    expect(bytesOutsideSectionsChanged(`# lead\n\n${root}`, `# other lead\n\n${root}`)).toBe(true);
  });

  test('a section whose data changes owns its bytes and the comment lines directly above it: false', () => {
    expect(bytesOutsideSectionsChanged(root, root)).toBe(false);
    expect(bytesOutsideSectionsChanged(root, root.replace('name: Synthetic', 'name: Renamed'))).toBe(false);
    expect(bytesOutsideSectionsChanged(root, root.replace('name: Synthetic', 'name: Renamed').replace('# the project', '# renamed'))).toBe(false);
    expect(bytesOutsideSectionsChanged(root, `${root}triggers: []\n`)).toBe(false);
    expect(bytesOutsideSectionsChanged(`${root}triggers: []\n`, root)).toBe(false);
    expect(bytesOutsideSectionsChanged(root, root.trimEnd())).toBe(false);
    expect(bytesOutsideSectionsChanged(null, root)).toBe(false);
  });

  test('a data change does not cover a comment of another section; a side that is no block map or no YAML: true', () => {
    expect(bytesOutsideSectionsChanged(root, root.replace('name: Synthetic', 'name: Renamed').replace('# Synthetic root', '# x'))).toBe(true);
    expect(bytesOutsideSectionsChanged('{a: 1}\n', '{a: 1} # c\n')).toBe(true);
    expect(bytesOutsideSectionsChanged(root, `${root}: [\n`)).toBe(true);
  });
});
