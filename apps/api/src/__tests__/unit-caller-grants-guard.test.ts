/**
 * A session's Files level comes from one helper (Drive-style Access Plan,
 * decisions AD12, AD24; PR7f round 7).
 *
 * drives/caller-grants.ts `callerGrants` turns a drive's stored grants into
 * what a session-bound credential reaches: the AD12 filter
 * (`grantReachesSessions`) and the cut to its file scope
 * (`fileScopeOfSession`, `narrowOwnFolderGrants`). A reader that filters
 * grants for a session itself builds a level without the cut: the Artifact
 * routes once did (a narrowed session shared and read any file of its person's
 * folder). This reads every API source file and fails on such a reader.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const SRC = join(import.meta.dir, '..');

/** Each rule's name, and the only files that may name it (its definition, and the helper). */
const ONLY_IN: Record<string, readonly string[]> = {
  // drives/folders.ts also asks it in `sessionMountCandidates`: the box's mount plan, cut by the same file scope.
  grantReachesSessions: ['drives/folders.ts', 'drives/caller-grants.ts'],
  narrowOwnFolderGrants: ['drives/own-files.ts', 'drives/caller-grants.ts'],
  fileScopeOfSession: ['drives/own-file-defaults.ts', 'drives/caller-grants.ts'],
};

/** The readers that build a caller's Files level from the stored grants: each one calls the helper. */
const READERS: Record<string, string> = {
  'drives/service.ts': 'driveSubjectFor (the Files routes)',
  'artifacts/service.ts': 'levelAt (the Artifact routes)',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== '__tests__' && entry !== 'node_modules') sourceFiles(path, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** Every use of `name` in code (not an import, an export list or a comment): `file:line`. */
function uses(file: string, names: readonly string[]): Array<{ name: string; site: string }> {
  const text = readFileSync(file, 'utf8');
  if (!names.some((n) => text.includes(n))) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Array<{ name: string; site: string }> = [];
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && names.includes(n.text)) {
      const parent = n.parent;
      const declared = ts.isFunctionDeclaration(parent) && parent.name === n;
      const listed = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
      if (!declared && !listed) found.push({ name: n.text, site: `${relative(SRC, file)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}` });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("a session's Files level comes from drives/caller-grants.ts", () => {
  test('no other module filters stored grants for a session or cuts them to its file scope', () => {
    const names = Object.keys(ONLY_IN);
    const outside = sourceFiles(SRC)
      .flatMap((file) => uses(file, names))
      .filter(({ name, site }) => !ONLY_IN[name]!.includes(site.slice(0, site.lastIndexOf(':'))))
      .map(({ name, site }) => `${site} ${name}`);
    expect(outside).toEqual([]);
  });

  test('every reader that builds a Files level from the stored grants calls callerGrants', () => {
    const missing = Object.entries(READERS)
      .filter(([file]) => uses(join(SRC, file), ['callerGrants']).length === 0)
      .map(([file, reader]) => `${file} ${reader}`);
    expect(missing).toEqual([]);
  });
});
