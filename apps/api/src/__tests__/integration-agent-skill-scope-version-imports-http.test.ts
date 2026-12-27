/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit whose `imports:` do not resolve fails closed.
 * The commit's config cannot name the files of the agents and skills its
 * imported file declares, so a member the scope applies to reads no file
 * there but the root manifest. An earlier commit whose imports resolve does
 * not decide it: the broken commit can declare what that commit does not.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths. Each commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`); its root manifest names only `editor` and imports
 * `shared/team.yaml`:
 * - `resolved`: `shared/team.yaml` declares `writer` and `notes` at the old paths;
 * - `importGone`: the same root, and the commit does not hold the imported file;
 * - `importNotYaml`: the same root, and the imported file is not YAML;
 * - `rootNotYaml`: after `importGone`, a root that is not YAML. It reads as
 *   `importGone`, the newest earlier commit whose root is YAML, as the head
 *   config reads a head that is not YAML.
 * At `resolved`, OUT reads neither old path; IN and the owner read both. At
 * the other three, OUT and IN read only `kortix.yaml`; the owner reads every file.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { NOT_YAML, OLD_FILES, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

const ROOT = 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
const TEAM = 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n';

let w: ScopedCommits;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-imports-http');
  w = await scopedCommits('agent-skill-scope-version-imports', {
    resolved: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': TEAM } },
    importGone: { files: { ...OLD_FILES, 'kortix.yaml': ROOT }, parent: 'resolved' },
    importNotYaml: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': NOT_YAML }, parent: 'importGone' },
    rootNotYaml: { files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML }, parent: 'importGone' },
  });
});

afterAll(async () => {
  await w?.remove();
});

describe('a commit whose imports resolve', () => {
  test("the agent's prompt file and the skill folder its imported file declares are hidden", async () => {
    await w.expectHidden('resolved', 'prompts/writer.md');
    await w.expectHidden('resolved', 'lib/skills/notes/SKILL.md');
  });
});

describe('a commit whose imports do not resolve', () => {
  test('an imported file the commit no longer holds: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('importGone');
  });

  test('an imported file that is not YAML: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('importNotYaml');
  });

  test('a root that is not YAML, after a commit whose imports do not resolve: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('rootNotYaml');
  });
});
