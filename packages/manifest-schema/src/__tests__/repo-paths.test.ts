/**
 * Repository paths written as every reader opens them (Drive-style Access
 * Plan A7.8, the rule of AD49). Every key that names a repository file or
 * folder ({@link walkRepositoryPaths}, the walk the API's AD49 check reads)
 * gets one finding for a value no reader opens as written: an empty, `.` or
 * `..` segment, a leading or trailing `/`, a `\`, a percent-encoded byte, a
 * `?` or `#`, or space around it. The finding is `newOnly`: a running
 * project keeps what the file names, and its severity is the named switch
 * `NON_CANONICAL_PATH_SEVERITY`.
 */
import { describe, expect, test } from 'bun:test';
import {
  isCanonicalRepoPath,
  type ManifestIssue,
  NON_CANONICAL_PATH_SEVERITY,
  usableManifest,
  validateManifest,
  walkRepositoryPaths,
} from '../index.ts';

/** `v` at every key the walk reads, and as the root's one import. */
const everyKeyAt = (v: string) => ({
  imports: [v],
  agents: { writer: { prompt_file: v, tools: '*' } },
  commands: { ship: { prompt_file: v } },
  skills: { vault: v },
  tools: { lookup: v },
  environments: { base: { dockerfile: v } },
  connectors: [{ slug: 'crm', provider: 'openapi', spec: v }],
  extensions: { audit: { pi: v }, pkg: { pi: { source: v } } },
  evals: { nightly: { config: v }, inline: { tasks: [v], datasets: [{ path: v }] } },
  sandboxes: [{ slug: 'old', dockerfile: v }],
  sandbox: { templates: [{ slug: 'older', dockerfile: v }] },
});

/** Each key of {@link everyKeyAt}, as the walk names it and as an issue names it. */
const KEYS: Array<[key: string, issuePath: string]> = [
  ['agents.writer.prompt_file', 'agents.writer.prompt_file'],
  ['commands.ship.prompt_file', 'commands.ship.prompt_file'],
  ['skills.vault', 'skills.vault'],
  ['tools.lookup', 'tools.lookup'],
  ['environments.base.dockerfile', 'environments.base.dockerfile'],
  ['connectors.crm.spec', 'connectors[0].spec'],
  ['extensions.audit.pi', 'extensions.audit.pi'],
  ['extensions.pkg.pi', 'extensions.pkg.pi.source'],
  ['evals.nightly.config', 'evals.nightly.config'],
  ['evals.inline.tasks', 'evals.inline.tasks[0]'],
  ['evals.inline.datasets', 'evals.inline.datasets[0].path'],
  ['sandboxes.old.dockerfile', 'sandboxes[0].dockerfile'],
  ['sandbox.templates.older.dockerfile', 'sandbox.templates[0].dockerfile'],
];

/** Spellings of `notes/notes.md` no reader opens as written, each with the spelling to write instead (null: none). */
const SPELLINGS: Array<[name: string, value: string, write: string | null]> = [
  ['an empty segment', 'notes//notes.md', 'notes/notes.md'],
  ['a leading ./', './notes/notes.md', 'notes/notes.md'],
  ['a . segment', 'notes/./notes.md', 'notes/notes.md'],
  ['a trailing /', 'notes/notes.md/', 'notes/notes.md'],
  ['space around it', ' notes/notes.md ', 'notes/notes.md'],
  ['a leading /', '/notes/notes.md', null],
  ['a .. segment', 'x/../notes/notes.md', null],
  ['a backslash', 'docs\\notes.md', null],
  ['a percent-encoded byte', 'docs%2Fnotes.md', null],
  ['a ? suffix', 'notes/notes.md?raw=1', null],
  ['a # suffix', 'notes/notes.md#top', null],
];

/**
 * The validator checks a deprecated shape after its in-memory rewrite, as
 * every other check does: `sandbox.templates[0]` (slug `older`) is checked
 * as `environments.older`.
 */
const REWRITTEN: Record<string, string> = { 'sandbox.templates[0].dockerfile': 'environments.older.dockerfile' };
const at = (issues: readonly ManifestIssue[], path: string) => issues.filter((i) => i.path === (REWRITTEN[path] ?? path));
const message = (write: string | null) =>
  `is a repository path no reader opens as written: write it from the repository root, with no empty, "." or ".." segment, no "/" at either end, no "\\", no percent-encoded byte, no "?" or "#", and no space around it.${write ? ` Write "${write}".` : ''}`;

describe('walkRepositoryPaths', () => {
  test('visits every key that names a repository file or folder, keyed by the name of its entry, with the path an issue names', () => {
    const seen: string[] = [];
    walkRepositoryPaths(everyKeyAt('notes/notes.md'), (key, value, folder, issuePath) => {
      if (value !== undefined) seen.push(`${key} ${issuePath} ${folder} ${String(value)}`);
    });
    expect(seen.map((line) => line.split(' ').slice(0, 2))).toEqual(KEYS);
    expect(seen.filter((line) => line.split(' ')[2] === 'true').map((line) => line.split(' ')[0])).toEqual([
      'skills.vault',
      'extensions.audit.pi',
      'extensions.pkg.pi',
      'evals.inline.tasks',
      'evals.inline.datasets',
    ]);
  });

  test('a remote eval source (git_url) names a path in another repository: not visited', () => {
    const seen: string[] = [];
    walkRepositoryPaths({ evals: { remote: { tasks: [{ path: 'tasks', git_url: 'https://example.test/t.git' }] } } }, (key, value) => {
      if (value !== undefined) seen.push(key);
    });
    expect(seen).toEqual([]);
  });
});

describe('isCanonicalRepoPath', () => {
  test('canonical: written from the root, no empty, . or .. segment, no \\, %XX, ? or #, no control character, no space around it', () => {
    for (const ok of ['notes/notes.md', 'a', '.kortix/tools/x.ts', 'with space/inside.md', 'v1.2/notes..md']) expect([ok, isCanonicalRepoPath(ok)]).toEqual([ok, true]);
    for (const [, bad] of SPELLINGS) expect([bad, isCanonicalRepoPath(bad)]).toEqual([bad, false]);
    for (const bad of ['', '.', '..', 'notes/\u0000x', 'notes/\u007fx']) expect([bad, isCanonicalRepoPath(bad)]).toEqual([bad, false]);
  });

  test('an import (folderSlash) may end in one /', () => {
    expect([isCanonicalRepoPath('agents/', true), isCanonicalRepoPath('agents//', true), isCanonicalRepoPath('agents/')]).toEqual([true, false, false]);
  });
});

describe('a non-canonical repository path', () => {
  test(`the switch is ${NON_CANONICAL_PATH_SEVERITY}: a file as it stands stays valid, a workspace with path access refuses a new one (the API)`, () => {
    expect(NON_CANONICAL_PATH_SEVERITY).toBe('warning');
  });

  test.each(SPELLINGS)('written with %s: one finding at every key the walk reads, newOnly, naming the spelling to write', (_name, value, write) => {
    const { issues } = validateManifest(everyKeyAt(value));
    for (const [, path] of KEYS) {
      const here = at(issues, path);
      const ownError = here.filter((i) => i.severity === 'error' && !i.newOnly);
      // A key whose own check refuses the value already says so: no second finding.
      if (ownError.length > 0) {
        expect([path, here.filter((i) => i.newOnly).length]).toEqual([path, 0]);
        continue;
      }
      expect([path, here.map((i) => ({ severity: i.severity, newOnly: i.newOnly, message: i.message }))]).toEqual([
        path,
        [{ severity: NON_CANONICAL_PATH_SEVERITY, newOnly: true, message: message(write) }],
      ]);
    }
  });

  test('an import: the same rule, one trailing / allowed (a folder import)', () => {
    const findings = (v: string) => at(validateManifest({ imports: [v] }).issues, 'imports[0]').map((i) => [i.severity, i.newOnly ?? false]);
    expect(findings('agents/')).toEqual([]);
    expect(findings('notes/notes.yaml#top')).toEqual([[NON_CANONICAL_PATH_SEVERITY, true]]);
    expect(findings('docs%2Fnotes.yaml')).toEqual([[NON_CANONICAL_PATH_SEVERITY, true]]);
    // The import pattern refuses `..` itself: one error, no second finding.
    expect(findings('x/../notes.yaml')).toEqual([['error', false]]);
  });

  test('the keys the schema checked loosely before (Dockerfiles, a connector spec, eval paths) now say so too', () => {
    const { issues } = validateManifest(everyKeyAt('notes//job.yaml'));
    for (const path of ['environments.base.dockerfile', 'connectors[0].spec', 'evals.nightly.config', 'evals.inline.tasks[0]', 'evals.inline.datasets[0].path', 'sandboxes[0].dockerfile', 'sandbox.templates[0].dockerfile']) {
      expect([path, at(issues, path).map((i) => i.newOnly)]).toEqual([path, [true]]);
    }
  });

  test('a canonical value, a URL, an npm: pin and a blank value: no finding', () => {
    for (const v of ['notes/notes.md', 'https://example.test/spec.json', 'npm:synthetic-ext@1.0.0']) {
      expect([v, validateManifest(everyKeyAt(v)).issues.filter((i) => i.newOnly)]).toEqual([v, []]);
    }
  });

  test('a running project applies the file as before: usableManifest keeps the environment and its agent', () => {
    const { parsed, issues } = validateManifest('agents:\n  worker:\n    prompt: p\n    tools: "*"\n    environment: base\nenvironments:\n  base:\n    dockerfile: ./Dockerfile\n');
    expect(issues.filter((i) => i.newOnly).map((i) => i.path)).toEqual(['environments.base.dockerfile']);
    const usable = usableManifest(parsed, issues) as { environments: Record<string, unknown>; agents: Record<string, { enabled?: boolean }> };
    expect(usable.environments.base).toEqual({ dockerfile: './Dockerfile' });
    expect(usable.agents.worker!.enabled).toBeUndefined();
  });
});
