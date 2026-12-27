import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createPartialStoreFixture, type PartialStoreFixture } from '../projects/git/__tests__/partial-store-fixture';
import { __resetCompiledAtCommitForTests, PromptFilesTooLargeError, resolveCompiledAgentConfigForSession, resolveSelectedAgentConfigForSession } from '../projects/lib/compile-agent-config';
import { sessionGovernance } from '../projects/lib/session-governance';
import { MemoryConfigArchiveStore } from './__tests__/fakes';
import { __clearConfigReleaseCachesForTests, buildConfigRelease } from './builder';

let fx: PartialStoreFixture | undefined;
beforeEach(() => {
  __resetCompiledAtCommitForTests();
  __clearConfigReleaseCachesForTests();
});
afterEach(async () => { await fx?.cleanup(); fx = undefined; });

for (const legacy of [false, true]) {
  test(`${legacy ? 'legacy overlay' : 'shared and missing paths'}: count only distinct prompt text actually read`, async () => {
    const body = 'Lead. 😀\n';
    const file = `---\ndescription: Leads.\n---\n${body}`;
    const chars = legacy ? body.length : file.length;
    const manifest = legacy
      ? 'kortix_version: 2\ndefault_agent: lead\nagents:\n  lead:\n    file: agents/lead.md\n'
      : 'default_agent: lead\nagents:\n  lead:\n    prompt_file: agents/lead.md\n    commands: all\n  helper:\n    prompt_file: agents/lead.md\n  missing:\n    prompt_file: agents/missing.md\ncommands:\n  again:\n    prompt_file: agents/lead.md\n  missing:\n    prompt_file: commands/missing.md\n';
    fx = await createPartialStoreFixture({
      'kortix.yaml': manifest,
      'agents/lead.md': file,
      'unused.md': 'Not a declared prompt.'.repeat(100),
    });
    const sha = await fx.push({}, 'same files');
    const project = fx.project;
    for (const compile of [
      (maxPromptChars?: number) => resolveCompiledAgentConfigForSession(project, sha, { maxPromptChars }),
      (maxPromptChars?: number) => resolveSelectedAgentConfigForSession(project, 'lead', sha, { maxPromptChars }),
    ]) {
      await expect(compile(chars - 1)).rejects.toBeInstanceOf(PromptFilesTooLargeError);
      const exact = await compile(chars);
      expect(JSON.parse(exact ?? '{}').agent.lead.prompt).toBe(body);
      await expect(compile(chars - 1)).rejects.toBeInstanceOf(PromptFilesTooLargeError);
      expect(await compile(chars)).toBe(exact);
      expect(await compile()).toBe(exact);
    }
  });
}

test('an immutable SHA stays pinned and a fresh branch compile uses the new prompt count', async () => {
  const manifest = 'default_agent: lead\nagents:\n  lead:\n    prompt_file: agents/lead.md\n';
  fx = await createPartialStoreFixture({ 'kortix.yaml': manifest, 'agents/lead.md': 'old' });
  const first = await fx.push({}, 'first');
  const project = fx.project;
  for (const selection of ['project', 'lead']) {
    const compile = (ref: string, maxPromptChars: number) => selection === 'project'
      ? resolveCompiledAgentConfigForSession(project, ref, { maxPromptChars, forceRefresh: true })
      : resolveSelectedAgentConfigForSession(project, selection, ref, { maxPromptChars, forceRefresh: true });
    const original = await compile(first, 3);
    expect(await compile('main', 3)).toBe(original);
    const second = await fx.push({ 'agents/lead.md': 'new and longer' }, 'new prompt');
    await expect(compile('main', 3)).rejects.toBeInstanceOf(PromptFilesTooLargeError);
    const latest = await compile('main', 14);
    expect(JSON.parse(latest ?? '{}').agent.lead.prompt).toBe('new and longer');
    expect(await compile(second, 14)).toBe(latest);
    expect(await compile(first, 3)).toBe(original);
    await fx.push({ 'agents/lead.md': 'old' }, 'restore');
  }
});

test.each(['project', 'agent:helper'] as const)('%s release rejects excess prompt text cold and after permissive session compilation', async (variant) => {
  const names = ['lead', 'helper', 'writer', 'reviewer'];
  const size = 4 * 1024 * 1024 + 16;
  fx = await createPartialStoreFixture({
    'kortix.yaml': `default_agent: lead\nagents:\n${names.map((name) => `  ${name}:\n    prompt_file: agents/${name}.md\n`).join('')}`,
    ...Object.fromEntries(names.map((name) => [`agents/${name}.md`, name.charAt(0).repeat(size)])),
  }, { projectId: crypto.randomUUID() });
  const sha = await fx.push({}, 'same files');
  const options = { store: new MemoryConfigArchiveStore(), noCache: true };
  const cold = await buildConfigRelease(fx.project, sha, variant, options);
  expect(cold.release_id).toBeNull();
  expect(cold.reason).toBe('compiled governance failed: the prompt files of kortix.yaml hold more than 16777216 characters in all');
  for (const maxPromptChars of [names.length * size, undefined]) {
    __resetCompiledAtCommitForTests();
    await sessionGovernance(fx.project, {
      sessionId: null,
      agentName: 'helper',
      repositoryAccess: variant === 'project',
    }, sha, { maxPromptChars });
    const warm = await buildConfigRelease(fx.project, sha, variant, options);
    expect(warm.release_id).toBeNull();
    expect(warm.compiled_governance).toBeNull();
    expect(warm.reason).toBe(cold.reason);
  }
});
