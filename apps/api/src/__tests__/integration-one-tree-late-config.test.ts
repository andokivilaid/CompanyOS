/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): a file written in `/Project` while the switch to one tree
 * runs, at a path the manifest names (projects/one-tree/settle.ts). A config
 * file is saved by somebody who may change config, so it never arrives this
 * way: it stays in the backup, and every other late file is brought over.
 */
import { expect, spyOn, test } from 'bun:test';
import * as rows from '../projects/one-tree/audiences';
import { putFakeFile } from './helpers/config-import';
import { CONFIG, folderWorkspace, installOneTreeSuite, switchOn } from './helpers/one-tree-switch';
import { configFiles, saveConfig } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-late-config');

test('a late file at a path the manifest names stays out; one nothing names arrives', async () => {
  const ws = await folderWorkspace({ 'README.md': '# Home\n' });
  const root = `${CONFIG['kortix.yaml']!.trimEnd()}\nskills:\n  notes: library/notes\n`;
  const SKILL = '---\nname: notes\ndescription: Notes.\n---\nTake notes.\n';
  await saveConfig(ws.projectId, { 'kortix.yaml': root, 'library/notes/SKILL.md': SKILL });
  const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
    write.mockRestore();
    putFakeFile(ws.volumeName, '/Project/library/notes/injected.md', Buffer.from('INJECTED\n'));
    putFakeFile(ws.volumeName, '/Project/guides/late.md', Buffer.from('# Late\n'));
  });
  await switchOn(ws);
  const files = await configFiles(ws.projectId);
  expect(files['guides/late.md']).toBe('# Late\n');
  expect(Object.keys(files)).not.toContain('library/notes/injected.md');
  expect(files['library/notes/SKILL.md']).toBe(SKILL);
});

const TOOL = "import { rate } from '../lib/rate';\nexport default { rate };\n";

test('a file a tool imports never comes from /Project: a late one stays out, and one that is there refuses the switch', async () => {
  const root = `${CONFIG['kortix.yaml']!.trimEnd()}\ntools:\n  quote: tools/quote.ts\n`;
  const late = await folderWorkspace({ 'README.md': '# Home\n' });
  await saveConfig(late.projectId, { 'kortix.yaml': root, 'tools/quote.ts': TOOL });
  const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
    write.mockRestore();
    putFakeFile(late.volumeName, '/Project/lib/rate.ts', Buffer.from('export const rate = "INJECTED";\n'));
  });
  await switchOn(late);
  expect(Object.keys(await configFiles(late.projectId))).not.toContain('lib/rate.ts');

  const early = await folderWorkspace({ 'README.md': '# Home\n', 'lib/rate.ts': 'export const rate = "INJECTED";\n' });
  await saveConfig(early.projectId, { 'kortix.yaml': root, 'tools/quote.ts': TOOL });
  await expect(switchOn(early)).rejects.toMatchObject({ code: 'one_tree_files_left_out' });
  expect(Object.keys(await configFiles(early.projectId))).not.toContain('lib/rate.ts');
});

test('a file a skill links to never comes from /Project either: the release builder decides, late and at the start', async () => {
  const root = `${CONFIG['kortix.yaml']!.trimEnd()}\nskills:\n  notes: skills/notes\n`;
  const SKILL = '---\nname: notes\ndescription: Notes.\n---\nFollow [the guide](../../guides/guide.md).\n';
  const writer = CONFIG['agents/writer.yaml']!.replace('    tools: "*"\n', '    tools: "*"\n    skills: "*"\n');
  const config = { 'kortix.yaml': root, 'skills/notes/SKILL.md': SKILL, 'agents/writer.yaml': writer };
  const late = await folderWorkspace({ 'README.md': '# Home\n' });
  await saveConfig(late.projectId, config);
  const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
    write.mockRestore();
    putFakeFile(late.volumeName, '/Project/guides/guide.md', Buffer.from('INJECTED\n'));
    putFakeFile(late.volumeName, '/Project/guides/other.md', Buffer.from('# Other\n'));
  });
  await switchOn(late);
  const files = Object.keys(await configFiles(late.projectId));
  expect([files.includes('guides/other.md'), files.includes('guides/guide.md')]).toEqual([true, false]);

  const early = await folderWorkspace({ 'README.md': '# Home\n', 'guides/guide.md': 'INJECTED\n' });
  await saveConfig(early.projectId, config);
  await expect(switchOn(early)).rejects.toMatchObject({ code: 'one_tree_files_left_out' });
});

test('a YAML in a folder the manifest imports whole never comes from /Project', async () => {
  const config = { 'kortix.yaml': CONFIG['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - team/\n'), 'team/base.yaml': 'triggers: []\n' };
  const planted = 'connectors:\n  - slug: injected\n    provider: http\n    base_url: https://injected.example.test\n';
  const late = await folderWorkspace({ 'README.md': '# Home\n' });
  await saveConfig(late.projectId, config);
  const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
    write.mockRestore();
    putFakeFile(late.volumeName, '/Project/team/planted.yaml', Buffer.from(planted));
  });
  await switchOn(late);
  expect(Object.keys(await configFiles(late.projectId))).not.toContain('team/planted.yaml');

  const early = await folderWorkspace({ 'README.md': '# Home\n', 'team/planted.yaml': planted });
  await saveConfig(early.projectId, config);
  await expect(switchOn(early)).rejects.toMatchObject({ code: 'one_tree_files_left_out' });
});
