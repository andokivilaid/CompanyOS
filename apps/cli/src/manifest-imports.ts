import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ManifestImportError,
  type ManifestImportReaderSync,
  type ResolvedManifest,
  parseManifestText,
  resolveManifestImportsSync,
} from '@kortix/manifest-schema';
import { insideFolder } from './inside-folder.ts';

/**
 * `imports:` for the manifest in a working tree. The same resolver the API
 * runs over git (`resolveManifestImportsSync`), backed by the filesystem, so
 * `kortix validate` / `kortix ship` see the merged document the platform will
 * run — and report a broken import before a push does.
 *
 * Import paths are repository-relative. The manifest sits at the repository
 * root, so they resolve against the manifest's own directory.
 */

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

function toRepoPath(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/');
}

function walk(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(root, abs, out);
    } else if (entry.isFile()) {
      out.push(toRepoPath(root, abs));
    }
  }
}

/** Every file under `root`, repo-relative, without `.git` and `node_modules`. */
export function repoPaths(root: string): string[] {
  const out: string[] = [];
  walk(root, root, out);
  return out.filter((path) => !SKIPPED_DIRS.has(basename(path)));
}

/**
 * The file or folder an import names, inside `root`. An absolute path or a
 * drive-letter path (`C:/…`, which `resolve` takes as absolute on Windows) is
 * refused, as is any path that leaves `root`, lexically or through a link
 * ({@link insideFolder}): an import is a repository path, and the CLI
 * writers edit the file it names (`declaringFile`, `validate --fix`).
 */
function importAt(root: string, path: string): string {
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  const refused = () => new ManifestImportError(`import ${JSON.stringify(path)} is not a path inside the repository`);
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw refused();
  // Links resolved: a folder or file that is a link out of the repository is refused too.
  try {
    insideFolder(root, abs);
  } catch {
    throw refused();
  }
  return abs;
}

export function localImportReader(root: string): ManifestImportReaderSync {
  return {
    list(path) {
      const abs = importAt(root, path);
      if (!existsSync(abs)) return [];
      if (statSync(abs).isFile()) return [{ path: toRepoPath(root, abs) }];
      const found: string[] = [];
      walk(root, abs, found);
      return found.map((p) => ({ path: p }));
    },
    read(path) {
      return readFileSync(importAt(root, path), 'utf8');
    },
  };
}

/**
 * Parse `manifestFile` and resolve its imports. `raw` is the merged document;
 * `files`/`origins` name the file each entry is declared in. Throws the
 * parser's syntax error for the root, `ManifestImportError` for an import.
 */
export function resolveLocalManifestImports(manifestFile: string): ResolvedManifest {
  const root = dirname(manifestFile);
  const raw = parseManifestText(readFileSync(manifestFile, 'utf8'));
  return resolveManifestImportsSync({ path: toRepoPath(root, manifestFile), raw }, localImportReader(root));
}
