/**
 * The repository paths a manifest names, and the one spelling every reader
 * opens (Drive-style Access Plan A7.8, the rule of AD49).
 *
 * The git store and the config volume drop empty and `.` segments
 * (`memory//x` opens `memory/x`); pi and the release builder resolve a
 * leading `/` and `..`; a URL decoder, a `\` separator or a `?` / `#` suffix
 * can name another file. A key whose value is written another way than every
 * reader opens it can name, for one reader, a file the access rules never
 * looked at. {@link walkRepositoryPaths} is the one walk of every manifest key
 * that names a repository file or folder: the API's AD49 check
 * (apps/api/src/projects/config-source/config-paths.ts) reads it, and the
 * validator reports a value {@link isCanonicalRepoPath} refuses there
 * ({@link nonCanonicalPathIssues}).
 */
import type { ManifestIssue } from './index';

/** A control character: C0, DEL and C1 (`@kortix/api-contract` `CONFIG_PATH_CONTROL_CHARACTER`). */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** A value that names no repository path: a URL, an `npm:` pin, any other `scheme:` value. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * True when `value` is a repository path written as every reader opens it:
 * from the repository root, no space around it, no empty, `.` or `..`
 * segment (no `//`, leading `./`, `/./`, leading or trailing `/`), no `\`,
 * no control character, no percent-encoded byte, no `?` or `#`. With
 * `folderSlash` (an import: a folder import ends in `/`) one trailing `/` is
 * allowed.
 */
export function isCanonicalRepoPath(value: string, folderSlash = false): boolean {
  const body = folderSlash && value.endsWith('/') ? value.slice(0, -1) : value;
  return (
    body !== '' &&
    body === body.trim() &&
    body.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    !/[\\?#]|%[0-9a-f]{2}/i.test(body) &&
    !CONTROL_CHARACTER.test(body)
  );
}

/**
 * One value a walked key holds: the key, keyed by the name of its entry (a
 * list entry by its `slug`, else its index: `connectors.crm.spec`), the value
 * as written, whether it names a folder or may name one, and the path a
 * validator issue names it by (`connectors[0].spec`).
 */
export type RepositoryPathVisit = (key: string, value: unknown, folder: boolean, issuePath: string) => void;

const table = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const entries = (value: unknown) => Object.entries(table(value) ?? {});
/** A list's entries: the key name (the `slug`, else the index) and the index. */
const named = (value: unknown) =>
  list(value).map((entry, index) => {
    const t = table(entry);
    return { name: typeof t?.slug === 'string' ? t.slug : String(index), index, entry: t };
  });

/**
 * Every key of a manifest document (`raw`, imports resolved) that names a
 * repository file or folder: the `prompt_file` of agents and commands, skill
 * folders, tool modules, environment and template `dockerfile`s, connector
 * `spec`s, pi package sources of extensions (a path, or `{ source }`), and
 * eval suite `config` files and `tasks` / `datasets` folders. A remote eval
 * source (`git_url`) names a path in another repository: not visited. The
 * declared `imports` are not visited: a caller reads them itself (an import
 * may end in `/`).
 */
export function walkRepositoryPaths(raw: Record<string, unknown>, visit: RepositoryPathVisit): void {
  for (const key of ['agents', 'commands']) {
    for (const [name, entry] of entries(raw[key])) visit(`${key}.${name}.prompt_file`, table(entry)?.prompt_file, false, `${key}.${name}.prompt_file`);
  }
  for (const [name, value] of entries(raw.skills)) visit(`skills.${name}`, value, true, `skills.${name}`);
  for (const [name, value] of entries(raw.tools)) visit(`tools.${name}`, value, false, `tools.${name}`);
  for (const [name, entry] of entries(raw.environments)) visit(`environments.${name}.dockerfile`, table(entry)?.dockerfile, false, `environments.${name}.dockerfile`);
  for (const { name, index, entry } of named(raw.connectors)) visit(`connectors.${name}.spec`, entry?.spec, false, `connectors[${index}].spec`);
  for (const [name, entry] of entries(raw.extensions)) {
    const pi = table(entry)?.pi;
    if (table(pi)) visit(`extensions.${name}.pi`, table(pi)!.source, true, `extensions.${name}.pi.source`);
    else visit(`extensions.${name}.pi`, pi, true, `extensions.${name}.pi`);
  }
  for (const [name, entry] of entries(raw.evals)) {
    const suite = table(entry);
    visit(`evals.${name}.config`, suite?.config, false, `evals.${name}.config`);
    for (const kind of ['tasks', 'datasets']) {
      const value = suite?.[kind];
      const sources = typeof value === 'string' ? [value] : list(value);
      sources.forEach((source, index) => {
        const t = table(source);
        if (t?.git_url) return;
        const at = typeof value === 'string' ? `evals.${name}.${kind}` : `evals.${name}.${kind}[${index}]`;
        visit(`evals.${name}.${kind}`, t ? t.path : source, true, t ? `${at}.path` : at);
      });
    }
  }
  for (const { name, index, entry } of named(raw.sandboxes)) visit(`sandboxes.${name}.dockerfile`, entry?.dockerfile, false, `sandboxes[${index}].dockerfile`);
  for (const { name, index, entry } of named(table(raw.sandbox)?.templates)) {
    visit(`sandbox.templates.${name}.dockerfile`, entry?.dockerfile, false, `sandbox.templates[${index}].dockerfile`);
  }
}

/**
 * The severity of a non-canonical repository path (Drive-style Access Plan
 * A7.8, design question A7.8-Q1). `warning` (recommended): a file as it
 * stands stays valid, so a running project, `kortix validate`, `kortix ship`
 * and an own-host provision answer as before; with `path_access` on, the API
 * refuses a change that adds one (400 `config_path_invalid`). `error`: every
 * save that adds one is refused (422 `MANIFEST_INVALID`), path access or
 * not; a file that already holds one still runs and saves its other changes
 * (`newOnly`), but `kortix validate` and `kortix ship` fail on it.
 */
export const NON_CANONICAL_PATH_SEVERITY: ManifestIssue['severity'] = 'warning';

/** The spelling both stores open for `value`, when it is canonical: empty and `.` segments and space around it dropped. */
function storedSpelling(value: string): string | null {
  const spelled = value
    .trim()
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  return !value.trim().startsWith('/') && isCanonicalRepoPath(spelled) ? spelled : null;
}

const message = (value: string) => {
  const write = storedSpelling(value);
  return `is a repository path no reader opens as written: write it from the repository root, with no empty, "." or ".." segment, no "/" at either end, no "\\", no percent-encoded byte, no "?" or "#", and no space around it.${write ? ` Write "${write}".` : ''}`;
};

/**
 * One `newOnly` finding ({@link NON_CANONICAL_PATH_SEVERITY}) for each value
 * of a walked key ({@link walkRepositoryPaths}) and each declared import that
 * is a repository path not written as every reader opens it. A URL or other
 * `scheme:` value, a blank value and a non-string are no repository path
 * here. A key whose own check already reported an error for its value gets
 * no second finding. `issues`: what the validator reported so far.
 */
export function nonCanonicalPathIssues(raw: Record<string, unknown>, issues: readonly ManifestIssue[]): ManifestIssue[] {
  const refused = new Set(issues.filter((i) => i.severity === 'error').map((i) => i.path));
  const out: ManifestIssue[] = [];
  const check = (value: unknown, path: string, folderSlash: boolean) => {
    if (typeof value !== 'string' || !value.trim() || SCHEME.test(value.trim())) return;
    if (refused.has(path) || isCanonicalRepoPath(value, folderSlash)) return;
    out.push({ path, message: message(value), severity: NON_CANONICAL_PATH_SEVERITY, newOnly: true });
  };
  list(raw.imports).forEach((value, index) => check(value, `imports[${index}]`, true));
  walkRepositoryPaths(raw, (_key, value, _folder, issuePath) => check(value, issuePath, false));
  return out;
}
