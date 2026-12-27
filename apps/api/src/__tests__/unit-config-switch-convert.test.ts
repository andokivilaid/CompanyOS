/**
 * The conversion of an old manifest at the switch to the config volume
 * (`config-switch/convert.ts`), as a pure function: the config in, the files
 * to write out, or the refusal by name. The switch around it is
 * `integration-config-switch-legacy.test.ts`. Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { parseManifestText } from '@kortix/manifest-schema';
import { memoryVersion, type MemoryFile } from '../projects/config-source/memory';
import { provenConversion, withWrites } from '../projects/config-switch/convert';

const project = { manifestPath: 'kortix.yaml' };
const filesOf = (files: Record<string, string>): MemoryFile[] => Object.entries(files).map(([path, text]) => ({ path, bytes: new Uint8Array(Buffer.from(text)), mode: 0o644 }));

async function convert(files: Record<string, string>, served?: Record<string, string>) {
  const input = filesOf(files);
  const conversion = await provenConversion({ project, files: input, version: 'v1', ...(served ? { served: memoryVersion('v1', filesOf(served), null).reader } : {}) });
  const after = conversion ? withWrites(input, conversion) : input;
  return { conversion, after: Object.fromEntries(after.map((file) => [file.path, Buffer.from(file.bytes).toString()])) };
}

const V2 = (agents: string, rest = '') => `kortix_version: 2\ndefault_agent: lead\nagents:\n${agents}${rest}`;
const LEAD = '  lead: { file: agents/lead.md, connectors: none, secrets: none, skills: [] }\n';
const PROMPT = '---\ndescription: Leads.\nmode: primary\n---\nYou lead.\n';

describe('the conversion of an old manifest', () => {
  test('is nothing for the current format, and nothing the second time', async () => {
    expect((await convert({ 'kortix.yaml': 'agents:\n  lead: { description: Leads. }\n' })).conversion).toBeNull();
    const { conversion, after } = await convert({ 'kortix.yaml': V2(LEAD), 'agents/lead.md': PROMPT });
    expect(conversion).toMatchObject({ from: 2, removes: [] });
    expect((await convert(after)).conversion).toBeNull();
  });

  test('keeps an agent closed: no grant comes from a list that is empty or absent', async () => {
    const { after } = await convert({ 'kortix.yaml': V2(LEAD, '  bare: { file: agents/bare.md }\n'), 'agents/lead.md': PROMPT, 'agents/bare.md': 'You do little.\n' });
    const { agents } = parseManifestText(after['kortix.yaml']!) as { agents: Record<string, Record<string, unknown>> };
    for (const name of ['lead', 'bare']) {
      for (const key of ['connectors', 'secrets', 'skills']) expect([name, key, agents[name]![key]]).not.toEqual([name, key, '*']);
    }
  });

  test('two agents on one prompt file keep it', async () => {
    const { after } = await convert({ 'kortix.yaml': V2(LEAD, '  second: { file: agents/lead.md, connectors: none, secrets: none, skills: [] }\n'), 'agents/lead.md': PROMPT });
    expect(after['agents/lead.md']).toContain('You lead.');
  });

  test("a prompt that is also a skill's file keeps its frontmatter", async () => {
    const skill = '---\nname: lead\ndescription: Leads.\n---\nYou lead.\n';
    const { after } = await convert({ 'kortix.yaml': V2('  lead: { file: skills/lead/SKILL.md, connectors: none, secrets: none, skills: all }\n', 'skills:\n  lead: skills/lead\n'), 'skills/lead/SKILL.md': skill });
    expect(after['skills/lead/SKILL.md']).toBe(skill);
  });

  test('evals stay, and what the format has no place for is named', async () => {
    const { conversion, after } = await convert({ 'kortix.yaml': V2(LEAD, 'evals:\n  smoke: { tasks: [{ path: bench/smoke }], agents: [{ name: oracle }] }\ntrigger_session_readers: [lead]\n'), 'agents/lead.md': PROMPT });
    expect(after['kortix.yaml']).toContain('evals:');
    expect(conversion!.dropped).toEqual([expect.stringMatching(/^trigger_session_readers /)]);
  });

  test('refuses a manifest that does not read, by its path', async () => {
    await expect(convert({ 'kortix.toml': 'kortix_version = 1\n[[agents\n' })).rejects.toMatchObject({ code: 'config_switch_manifest_invalid', detail: { paths: ['kortix.toml'] } });
  });

  test('refuses a conversion with an error, by its path', async () => {
    await expect(convert({ 'kortix.yaml': V2(LEAD, 'evals:\n  smoke: { agent: lead }\n'), 'agents/lead.md': PROMPT })).rejects.toMatchObject({ code: 'config_switch_manifest_invalid', detail: { paths: ['evals.smoke'] } });
  });

  test('refuses when what serves now says something else: a wider grant, another prompt', async () => {
    const files = { 'kortix.yaml': V2(LEAD), 'agents/lead.md': PROMPT };
    const refusal = (paths: string[]) => ({ code: 'config_switch_conversion_differs', detail: { paths: expect.arrayContaining(paths) } });
    await expect(convert(files, { ...files, 'kortix.yaml': V2(LEAD.replace('connectors: none', 'connectors: all')) })).rejects.toMatchObject(refusal(['agents.lead']));
    await expect(convert(files, { ...files, 'agents/lead.md': 'elsewhere.md' })).rejects.toMatchObject(refusal(['agents.lead']));
  });
});
