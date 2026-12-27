/**
 * Fixture of the agent and skill scope at a git commit: a synthetic project on
 * a local git upstream, with one branch per named commit.
 *
 * The head declares the `writer` prompt at `agents/writer.md`, the `notes`
 * skill at `skills/notes/`, and the first Kortix skill (K) at `tools/<K>/`.
 * Each commit holds exactly the files its test names, as a branch off its
 * parent (the head when it names none). IN is granted `writer`, `notes` and
 * K; OUT none of them. Both are project managers, as is the owner. IAM lets IN
 * and the owner use every agent and skill, so the scope does not apply to them.
 */
import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listManagedSkills } from '../../skills/catalog';
import { scopedProject, type Who } from './agent-skill-scope-workspace';
import { createLocalGitUpstream } from './local-git-upstream';

/** The first Kortix skill: the head declares it at `tools/<K>/`. */
export const K = listManagedSkills()[0]!.name;
const skillFile = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`;
const HEAD_FILES = {
  'kortix.yaml': `default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n  ${K}: tools/${K}\n`,
  'agents/writer.md': 'You write. Head prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': skillFile('notes'),
  [`tools/${K}/SKILL.md`]: skillFile(K),
};
/** A manifest that names the old paths: `writer`'s prompt at `prompts/writer.md`, `notes` at `lib/skills/notes/`. */
export const OLD_ROOT = 'default_agent: editor\nagents:\n  writer:\n    prompt_file: prompts/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: lib/skills/notes\n';
/** An `imports:` block that names `shared/team.yaml`. */
export const IMPORTS = 'imports:\n  - shared/team.yaml\n';
/** Text that is not YAML. */
export const NOT_YAML = 'agents: [unclosed\n';
/** The files of every commit besides its manifest: the old layout, a folder `skills/<K>/`, and `docs/guide.md`, which no resource names. */
export const OLD_FILES: Record<string, string> = {
  'prompts/writer.md': 'You write. Old private prompt.\n',
  'lib/skills/notes/SKILL.md': skillFile('notes'),
  'agents/editor.md': 'You edit.\n',
  [`skills/${K}/SKILL.md`]: skillFile(K),
  'docs/guide.md': 'A guide.\n',
};

/** The manifest files at the repository root: a scope that fails closed still serves them. */
const ROOT_MANIFESTS = ['kortix.yaml', 'kortix.yml', 'kortix.toml'];

/** One commit: exactly its files, and the commit before it (the head when absent). A parent is listed before its child. */
export interface CommitSpec {
  files: Record<string, string>;
  parent?: string;
}

export interface ScopedCommits {
  /** OUT gets 404 for `path` at `commit`; IN and the owner get the file. OUT still reads `docs/guide.md` there. */
  expectHidden(commit: string, path: string): Promise<void>;
  /**
   * The config at `commit` cannot decide the scope: OUT gets 404 for every
   * file of the commit but a root manifest file, which OUT reads. IN and the
   * owner read every file.
   */
  expectNoFile(commit: string): Promise<void>;
  /** Each named commit's SHA. */
  shas: Record<string, string>;
  /** `GET files/content` of `path` at `commit`, as `who`. */
  read(who: Who, path: string, commit: string): Promise<{ status: number; body: any }>;
  /** Deletes the project, its account and tokens, and the upstream. */
  remove(): Promise<void>;
}

export async function scopedCommits(label: string, commits: Record<string, CommitSpec>): Promise<ScopedCommits> {
  const upstream = createLocalGitUpstream(label, HEAD_FILES);
  const work = join(dirname(upstream.repoUrl), 'work-2');
  execFileSync('git', ['clone', '-q', upstream.repoUrl, work], { stdio: 'pipe' });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  const shas: Record<string, string> = {};
  for (const [name, { files, parent }] of Object.entries(commits)) {
    // `-B` from the parent, then the whole tree replaced: the commit holds exactly `files`.
    git('checkout', '-q', '-B', name, parent ?? 'main');
    git('rm', '-rq', '.');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', name);
    shas[name] = git('rev-parse', 'HEAD');
  }
  git('push', '-q', 'origin', ...Object.keys(commits));
  const project = await scopedProject(label, upstream.repoUrl, [['agent', 'writer'], ['skill', 'notes'], ['skill', K]]);
  const read = (who: Who, path: string, commit: string) => project.jsonAs(who, `/files/content?path=${path}&ref=${shas[commit]}`);
  return {
    shas,
    read,
    async expectHidden(commit, path) {
      expect([commit, path, await read('OUT', path, commit)]).toEqual([commit, path, { status: 404, body: { error: 'File not found' } }]);
      for (const who of ['IN', 'OWNER'] as const) {
        const res = await read(who, path, commit);
        expect([commit, path, who, res.status, res.body.content]).toEqual([commit, path, who, 200, commits[commit]!.files[path]]);
      }
      expect([commit, (await read('OUT', 'docs/guide.md', commit)).status]).toEqual([commit, 200]);
    },
    async expectNoFile(commit) {
      for (const [path, content] of Object.entries(commits[commit]!.files)) {
        const manifest = ROOT_MANIFESTS.includes(path);
        const out = await read('OUT', path, commit);
        expect([commit, path, out.status, manifest ? out.body.content : out.body]).toEqual([commit, path, manifest ? 200 : 404, manifest ? content : { error: 'File not found' }]);
        for (const who of ['IN', 'OWNER'] as const) {
          const res = await read(who, path, commit);
          expect([commit, path, who, res.status, res.body.content]).toEqual([commit, path, who, 200, content]);
        }
      }
    },
    async remove() {
      await project.remove();
      upstream.remove();
    },
  };
}
