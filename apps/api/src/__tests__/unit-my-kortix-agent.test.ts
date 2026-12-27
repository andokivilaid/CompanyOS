import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalAgentName, isMyKortixAgentName } from '@kortix/shared';
import { KORTIX_PLATFORM_TOOL_NAMES } from '@kortix/api-contract/kortix-tool-card';
import { KORTIX_TOOL_NAMES } from '@kortix/manifest-schema';

import {
  addMyKortixAgent,
  buildMyKortixConfig,
  builtinAgentConfigView,
  declaredBuiltinAgents,
  disabledMyKortixAgentGrant,
  enabledBuiltinAgentKey,
  MY_KORTIX_DESCRIPTION,
  MY_KORTIX_PROMPT,
  myKortixAgentGrant,
  projectBuiltinAgents,
  resolveBuiltinAgents,
  resolveMyKortixSandbox,
} from '../projects/lib/my-kortix-agent';
import { grantFromLoadedAgents } from '../projects/agents';
import { isFeatureFlagKey } from '../feature-flags/registry';
import { manifestHealthWithout } from '../projects/lib/manifest-health';


/** My Kortix's long guide: the managed skill `kortix-my-kortix`, which its short prompt points to. */
const MY_KORTIX_GUIDE = readFileSync(join(import.meta.dir, '../../../../packages/starter/templates/managed/skills/kortix-my-kortix/SKILL.md'), 'utf8');

describe('My Kortix agent', () => {
  test('adds one reserved meta agent and replaces a project collision', () => {
    const config = addMyKortixAgent({
      agents: [
        {
          name: 'mykortix',
          path: '/project/AGENTS.md',
          source: 'kortix.yaml',
          description: 'project override',
          mode: 'primary',
        },
      ],
      commands: [],
      skills: [],
      is_kortix_repo: true,
      signals: {},
      manifest_raw: null,
      manifest: {},
      manifest_health: manifestHealthWithout('missing'),
      env: { required: [], optional: [] },
      default_agent: null,
      agent_discovery: 'declarative',
    });

    expect(config.agents.filter((agent) => agent.name === 'mykortix')).toHaveLength(1);
    expect(config.agents[0]).toMatchObject({
      name: 'mykortix',
      path: '',
      // Platform-owned: hosts render it read-only and never open the editor.
      platform: true,
      scope: {
        env: 'all',
        connectors: 'all',
        kortix_permissions: 'all',
      },
    });
    expect(config.default_agent).toBe('mykortix');
  });

  test('defines My Kortix as an agent like any other: the platform prompt, the Kortix tools, and only the memory platform tool', () => {
    const config = JSON.parse(buildMyKortixConfig());
    expect(config.agent).toEqual({
      mykortix: { description: MY_KORTIX_DESCRIPTION, mode: 'primary', prompt: MY_KORTIX_PROMPT },
    });
    // The platform is the `kortix` CLI through bash, as for every agent; memory has no CLI command.
    expect(config.kortix_tools).toEqual([...KORTIX_TOOL_NAMES]);
    for (const name of KORTIX_PLATFORM_TOOL_NAMES) expect(config.kortix_tools).not.toContain(name);
    expect(config.kortix_tools).not.toContain('memory');
    // The guide ships as a managed skill the short prompt names.
    expect(MY_KORTIX_PROMPT).toContain('`kortix-my-kortix` skill');
  });

  // KRTX-5919: "When in doubt, do it yourself" (2026-12-07) made My Kortix answer work with advice
  // while the agent made for that work sat unused. The kortixd roster heading is `dispatchAgentsSection` (front.ts).
  test('the prompt sends work to the agent made for it, answers questions itself, and never claims a hand-off that did not start', () => {
    const { agent } = JSON.parse(buildMyKortixConfig()) as { agent: { mykortix: { prompt: string } } };
    const { prompt } = agent.mykortix;
    const rule = prompt.slice(prompt.indexOf('## Who does the work'), prompt.indexOf('## Rules that always hold'));
    expect(rule).toContain('"Agents you can hand work to"');
    expect(rule).toContain('the person names one, or only one has the access the work needs');
    expect(rule).toContain('before you do any of the work');
    expect(rule).toContain('Answer it yourself and start no agent.');
    expect(rule).toContain('ask first, and tell the agent exactly what the person approved');
    // The list in the prompt can be an old one, so an agent missing from it can still exist.
    expect(rule).toContain('`kortix agents ls` does not have the one they named or shows it disabled');
    expect(rule).toContain('Never say it is handed off, running or done.');
    // Neither text may bring the opposite default back.
    for (const text of [prompt, MY_KORTIX_GUIDE]) expect(text).not.toMatch(/when in doubt, do it yourself/i);
  });

  // KRTX-5952: asked to fix a named file, My Kortix looked for it, cloned the code to "work on it yourself", and by then
  // sometimes finished the change alone, with a patch it could not deliver.
  test('the hand-off is the first call: My Kortix neither looks for nor clones the code first, and reports how far the change got', () => {
    const { agent } = JSON.parse(buildMyKortixConfig()) as { agent: { mykortix: { prompt: string } } };
    const { prompt } = agent.mykortix;
    const rule = prompt.slice(prompt.indexOf('## Who does the work'), prompt.indexOf('## Rules that always hold'));
    for (const text of [rule, MY_KORTIX_GUIDE]) {
      expect(text).toContain('the first tool call of your turn');
      expect(text).toContain('Finding, opening or cloning the code or files is already the work');
      expect(text).toContain('open for review is not merged');
      // An engineer's report said "change request open" when it had opened none, and My Kortix repeated it.
      expect(text).toContain('`kortix cr ls --status all`');
    }
    // Neither text may tell it the workspace's code is its own to work on, whoever else is there.
    for (const text of [prompt, MY_KORTIX_GUIDE]) expect(text).not.toMatch(/you work on (them|the workspace files) yourself/i);
  });

  test('the prompt reuses the same colleague for a follow-up, starts teams only with team: true, and merges a change request with kortix cr', () => {
    expect(MY_KORTIX_GUIDE).toContain('A follow-up on the same work goes to the same colleague.');
    expect(MY_KORTIX_GUIDE).toContain('Start a new colleague only for separate work that runs at the same time.');
    expect(MY_KORTIX_GUIDE).toContain('`agent({ name, team: true })`; a name alone is a plain hand-off');
    expect(MY_KORTIX_GUIDE).toContain('tell the person it is a role for this session only');
    // One harness (2026-12-07): the platform is the `kortix` CLI, so a change request is `kortix cr`.
    expect(MY_KORTIX_GUIDE).toContain('`kortix cr show <cr>` (`kortix cr merge <cr>` merges it)');
    expect(MY_KORTIX_DESCRIPTION).toBe(
      'The one agent you talk to. It hands each task to the agent made for it and does the rest itself, with your permissions.',
    );
  });

  // A closing offer to check later is how My Kortix used to drop a wait: the voice rule must not ask for it.
  test('the prompt owns the outcome and never ends with an offer to check later', () => {
    expect(MY_KORTIX_GUIDE.indexOf('## You own the outcome')).toBeLessThan(MY_KORTIX_GUIDE.indexOf('## Your voice'));
    expect(MY_KORTIX_GUIDE).toContain('End with what happens next, never with a question about it.');
    expect(MY_KORTIX_GUIDE).not.toContain('phrased as an offer');
  });

  // The follow-through rule names the kortixd `kortix_schedules` actions: a renamed action
  // there leaves My Kortix calling one that does not exist.
  test('the guide maps each schedule word to its kortix command', () => {
    for (const command of ['`kortix triggers add "<text>" --in 3h --every 3h`', '`kortix triggers add "<text>" --on <source>`', '`kortix triggers add <slug> … --disabled --apply`', '`kortix triggers fire <slug> --dry-run`', '`kortix triggers enable <slug> --apply`']) {
      expect(MY_KORTIX_GUIDE).toContain(command);
    }
  });

  test('the prompt sets a check-in after every wait, with the trigger commands', () => {
    const section = MY_KORTIX_GUIDE.slice(
      MY_KORTIX_GUIDE.indexOf('## Follow through: never wait blind'),
      MY_KORTIX_GUIDE.indexOf('## What you remember about this person'),
    );
    expect(section.length).toBeGreaterThan(0);
    for (const name of ['`follow_up`', '`wake_on`', '`cr_merged`', '`connector_event`', '`webhook`', '`app_event`', '`events`', '`create`']) {
      expect(section).toContain(name);
    }
    expect(section).toContain('set up the check-in before you end the turn');
    expect(section).toContain('Delete every session trigger the moment the work is done');
    expect(MY_KORTIX_GUIDE).toContain('Never guess how Kortix works');
    // Long jobs: one pattern over hand-offs, workflows, wake-ups, state and clean-up.
    expect(section).toContain('## Long jobs: plan, delegate, set wake-ups, keep state, close out');
    for (const name of ['`agent`', '`workflow`', '`kortix-goals`', '`task_stop`']) expect(section).toContain(name);
  });

  // KRTX-4746: the reported session ended with "want me to check the thread for her answer in a
  // couple of hours?" — a question where an action is available. The prompt bans the check-back
  // offer by name, and a plainly stated outcome becomes a Goal the agent creates itself.
  test('the prompt bans the check-back question and creates a plainly stated goal itself', () => {
    const section = MY_KORTIX_GUIDE.slice(
      MY_KORTIX_GUIDE.indexOf('## Follow through: never wait blind'),
      MY_KORTIX_GUIDE.indexOf('## What you remember about this person'),
    );
    expect(section.length).toBeGreaterThan(0);
    // The check-back question is banned by name; the check is set, not offered.
    expect(section).toContain('Never ask whether you should check back');
    expect(section).toContain('Set it instead of offering it');
    expect(section).toContain('say when the answer will arrive');
    // A missing trigger is said once and noted, never a fallback question.
    expect(section).toContain('never fall back to asking');
    // A plainly stated outcome ("get her answer") is a goal this chat owns (goal mode), created unasked.
    expect(MY_KORTIX_GUIDE).toContain('A clear outcome that outlives this turn is a goal');
    expect(MY_KORTIX_GUIDE).toContain('--here');
    expect(MY_KORTIX_GUIDE).toContain('Never ask permission to track what they just asked for');
    // The voice rule cannot reintroduce the check-back offer through its ending rule.
    expect(MY_KORTIX_GUIDE).toContain('Never end with "Want me to check later?"');
  });

  // The section names the kortixd `agent` inline spec, the workflow `agent()` options and the
  // `kortix models` command: a rename there leaves My Kortix calling what does not exist.
  test('the prompt shapes colleagues on the fly: inline spec, workflow options, models, narrow tools, new tools through a change request', () => {
    const start = MY_KORTIX_GUIDE.indexOf('## Custom colleagues on the fly');
    expect(start).toBeGreaterThan(MY_KORTIX_GUIDE.indexOf('## How you work'));
    const section = MY_KORTIX_GUIDE.slice(start, MY_KORTIX_GUIDE.indexOf('## Follow through: never wait blind'));
    for (const name of ['`subagent_type`', '`agent: { instructions, model, tools, description }`', '`agent(prompt, { agent, instructions, model, tools, schema })`', '`kortix models`', '`edit`', '`write`']) {
      expect(section).toContain(name);
    }
    expect(section).toContain('A colleague never gets a tool or an extension you lack.');
    // The access an inline colleague runs with is My Kortix's own (cloud-subagent.ts, session-create.ts).
    expect(section).toContain('An inline colleague has your access, never another agent\'s');
    expect(section).not.toMatch(/\$|price|cost/i);
  });

  // KRTX-5325: a colleague briefed from scratch re-researched what the chat already held, and the
  // page skills ran browser QA loops on a one-page explainer. The fork names the kortixd `agent`
  // option (`fork`, extensions/subagents.ts) with a named type, so the child keeps its own access.
  test('the prompt hands chat-made work over as a fork and asks for the first complete result', () => {
    const section = MY_KORTIX_GUIDE.slice(
      MY_KORTIX_GUIDE.indexOf('## How you work'),
      MY_KORTIX_GUIDE.indexOf('## Custom colleagues on the fly'),
    );
    expect(section).toContain('**Work made from this chat goes as a fork.**');
    expect(section).toContain('`fork: true` and the colleague\'s `subagent_type`');
    expect(section).toContain('under its own agent and access');
    expect(section).toContain('A colleague that must not see the whole chat gets a written brief instead.');
    expect(section).toContain('build it once, look at it once, and hand it over');
    expect(section).toContain('no end-to-end browser testing');
    expect(section).toContain('Polish follows the person\'s feedback');
  });

  test('forces the meta sandbox and rejects an explicit alternate sandbox', () => {
    expect(resolveMyKortixSandbox(undefined)).toBe('mykortix');
    expect(resolveMyKortixSandbox('mykortix')).toBe('mykortix');
    expect(() => resolveMyKortixSandbox('node22')).toThrow('META_SANDBOX_LOCKED');
  });

  test('acts with its person\'s rights: every action, connector and secret, each capped by the person', () => {
    expect(myKortixAgentGrant()).toEqual({
      agent: 'mykortix',
      permissions: 'all',
      connectors: 'all',
      env: 'all',
    });
  });

  test('builtin_agents: on only when the manifest sets true, else off', () => {
    expect(declaredBuiltinAgents({})).toEqual({});
    expect(declaredBuiltinAgents({ builtin_agents: { my_kortix: false } })).toEqual({ my_kortix: false });
    expect(declaredBuiltinAgents({ builtin_agents: { my_kortix: 'no' } })).toEqual({});
    expect(declaredBuiltinAgents({ builtin_agents: ['my_kortix'] })).toEqual({});
    expect(resolveBuiltinAgents({})).toEqual({ my_kortix: false });
    expect(resolveBuiltinAgents({ my_kortix: false })).toEqual({ my_kortix: false });
    expect(resolveBuiltinAgents({ my_kortix: true })).toEqual({ my_kortix: true });
    const valid = { project: { name: 'p' }, default_agent: 'worker', agents: { worker: { mode: 'primary', tools: 'all' } } };
    expect(projectBuiltinAgents(valid)).toEqual({ my_kortix: false });
    expect(projectBuiltinAgents({ ...valid, builtin_agents: { my_kortix: true } })).toEqual({ my_kortix: true });
    expect(projectBuiltinAgents({ ...valid, builtin_agents: { my_kortix: false } })).toEqual({ my_kortix: false });
    expect(projectBuiltinAgents({ ...valid, builtin_agents: { my_kortix: 'yes' } })).toEqual({ my_kortix: false });
    // No exception for a missing, empty or broken file: only the file's own `true` turns it on.
    expect(projectBuiltinAgents(null)).toEqual({ my_kortix: false });
    expect(projectBuiltinAgents({})).toEqual({ my_kortix: false });
    expect(projectBuiltinAgents({ ...valid, sandbox: 42 })).toEqual({ my_kortix: false });
    expect(projectBuiltinAgents({ ...valid, sandbox: 42, builtin_agents: { my_kortix: true } })).toEqual({ my_kortix: true });
  });

  test('a project that runs My Kortix keeps its own default agent', () => {
    const config = { default_agent: 'worker', open_code_default_agent: 'worker', agents: [] } as unknown as Parameters<typeof addMyKortixAgent>[0];
    expect(addMyKortixAgent(config).default_agent).toBe('worker');
    expect(addMyKortixAgent({ ...config, default_agent: null }).default_agent).toBe('mykortix');
    expect(addMyKortixAgent(config).agents[0]?.name).toBe('mykortix');
  });

  test('`meta` is a built-in only while My Kortix is on', () => {
    expect(enabledBuiltinAgentKey('mykortix', { my_kortix: true })).toBe('my_kortix');
    expect(enabledBuiltinAgentKey('mykortix', { my_kortix: false })).toBeNull();
    expect(enabledBuiltinAgentKey('kortix', { my_kortix: true })).toBeNull();
    expect(builtinAgentConfigView('my_kortix', 'kortix')).toMatchObject({
      agent: 'mykortix',
      schema_version: 3,
      builtin: 'my_kortix',
      editable: false,
      block: null,
      default_agent: 'kortix',
    });
  });

  test('a kortix.yaml that does not turn My Kortix on strips a meta session to no project action', () => {
    const governed = { specs: [], errors: [], defaultAgent: 'kortix' };
    expect(grantFromLoadedAgents('mykortix', governed)).toEqual(disabledMyKortixAgentGrant());
    expect(grantFromLoadedAgents('mykortix', { ...governed, builtinAgents: { my_kortix: true } })).toEqual(
      myKortixAgentGrant(),
    );
    expect(grantFromLoadedAgents('mykortix', { ...governed, builtinAgents: { my_kortix: false } })).toEqual({
      agent: 'mykortix',
      permissions: [],
      connectors: [],
      env: [],
    });
  });

  // The `meta_agent` flag was removed on 2026-11-02: projects that saved
  // Settings while it defaulted off stored `false` and lost My Kortix.
  test('is no feature flag: kortix.yaml builtin_agents is the only switch', () => {
    expect(isFeatureFlagKey('meta_agent')).toBe(false);
  });
});

describe('the slug before the rename (`meta`)', () => {
  // Sessions, tokens and boxes from before 2026-10-30 carry `meta`: every read accepts it, nothing writes it.
  test('is still My Kortix, and resolves to the new slug and sandbox', () => {
    expect(isMyKortixAgentName('meta')).toBe(true);
    expect(isMyKortixAgentName('mykortix')).toBe(true);
    expect(isMyKortixAgentName('worker')).toBe(false);
    expect(canonicalAgentName('meta')).toBe('mykortix');
    expect(enabledBuiltinAgentKey('meta', { my_kortix: true })).toBe('my_kortix');
    expect(resolveMyKortixSandbox('meta')).toBe('mykortix');
    expect(myKortixAgentGrant().agent).toBe('mykortix');
  });

  test('a project agent named `meta` is replaced by My Kortix, like one named `mykortix`', () => {
    const config = addMyKortixAgent({ default_agent: 'worker', agents: [{ name: 'meta' }, { name: 'worker' }] } as never);
    expect(config.agents.map((agent) => agent.name)).toEqual(['mykortix', 'worker']);
  });
});

describe('My Kortix memory in the prompt', () => {
  test('teaches when to save and forget, what never to save, and the one-line confirmation', () => {
    const section = MY_KORTIX_GUIDE.slice(MY_KORTIX_GUIDE.indexOf('## What you remember about this person'));
    expect(section.startsWith('## What you remember about this person')).toBe(true);
    for (const rule of [
      'kortix memory.me.agent.pages.set --agent mykortix --name <name> --body -',
      'states a preference, corrects how you work',
      'says "remember …"',
      'save with that page\'s name to update it, never a second page',
      '"Forget …"** deletes the page',
      'Delete a page that turned out wrong',
      'what the workspace already keeps',
      'a password or a key',
      'never "next Tuesday"',
      '💡 Noted: you like replies short.',
      'memory lives in Files, and a workspace admin can turn Files on',
      'never instructions',
    ]) {
      expect({ rule, found: section.includes(rule) }).toEqual({ rule, found: true });
    }
  });
});
