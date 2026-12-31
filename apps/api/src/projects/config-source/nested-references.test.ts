/**
 * The paths config files name inside themselves (Drive-style Access Plan
 * A4.9, AD49): an eval suite's job file, a Postman spec's files, and the
 * imports of tool and pi package modules. A fake version (`files`) serves
 * every read. Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { boundedFileReader, readBudget, type VersionReader } from '../config-volume/record';
import { MAX_PARSED_MODULE_BYTES } from '../../config-releases/import-resolution';
import { MAX_NESTED_MODULES, NestedCheckTooLargeError, nestedContentDeclarations, nestedFilesOf, nestedReadRefusal, type NestedFiles } from './nested-references';

/** A version that holds `tree`: reads answer its text (null when absent), listings its paths. */
function version(tree: Record<string, string>): NestedFiles & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: async (path) => (reads.push(path), tree[path] ?? null),
    list: async (folder, recursive) => {
      const under = folder ? `${folder}/` : '';
      return Object.keys(tree).filter((path) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/')));
    },
    size: async (path) => (path in tree ? Buffer.byteLength(tree[path]!) : null),
  };
}

/** A config volume version reader over `tree`, as the save check reads one: listings with sizes, reads by path. */
function volume(tree: Record<string, string>): VersionReader {
  return {
    list: async (folder, recursive) => {
      const under = folder ? `${folder}/` : '';
      return Object.entries(tree)
        .filter(([path]) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/')))
        .map(([path, text]) => [path, Buffer.byteLength(text)] as [string, number]);
    },
    read: async (path) => {
      if (!(path in tree)) throw new Error(`${path} is not in the version`);
      return [tree[path]!, 'synthetic-sha'];
    },
  };
}
const pairs = (refs: Array<{ key: string; path: string; value: string }>) => refs.map(({ key, path, value }) => `${key} ${path} ${value}`);

describe('an eval suite config file', () => {
  test('its tasks and datasets that are content: keyed by the suite, a remote source and a config path left out', async () => {
    const files = version({
      'evals/job.yaml': 'tasks:\n  - memory/tasks\n  - path: evals/tasks\n  - path: x\n    git_url: https://example.test/t.git\ndatasets:\n  - path: apps/site/data\n',
    });
    const refs = await nestedContentDeclarations({ evals: { nightly: { config: 'evals/job.yaml' } } }, files);
    expect(pairs(refs)).toEqual(['evals.nightly.config.datasets apps/site/data apps/site/data', 'evals.nightly.config.tasks memory/tasks memory/tasks']);
  });

  test('a JSON job file, a job file that does not parse and one that is missing', async () => {
    const files = version({ 'evals/job.json': '{"tasks": ["memory/x"]}', 'evals/bad.yaml': 'tasks: [\n' });
    const raw = { evals: { a: { config: 'evals/job.json' }, b: { config: 'evals/bad.yaml' }, c: { config: 'evals/none.yaml' } } };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual(['evals.a.config.tasks memory/x memory/x']);
  });
});

describe('a Postman spec', () => {
  const INDEX = 'apis[] = {"apiId":"a1"}\n';
  const ENTITY = (file: string) => `[config.relations.apiDefinition]\nfiles[] = {"path":"${file}"}\n\n[config.relations.apiDefinition.metaData]\ntype = openapi:3\nrootFiles[] = ${file}\n`;

  test('an index whose definition file is content: named, and never read', async () => {
    const files = version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('memory/api.yaml'), 'memory/api.yaml': 'openapi: 3.0.0\n' });
    const raw = { connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }] };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual(['connectors.crm.spec.files memory/api.yaml memory/api.yaml']);
    expect(files.reads).not.toContain('memory/api.yaml');
  });

  test('a spec file whose read fails: the walk throws the failure, never reads the file as missing (A4.9 round 5)', async () => {
    const tree = { '.postman/api': INDEX, '.postman/api_a1': ENTITY('memory/api.yaml') };
    const files: NestedFiles = { ...version(tree), read: async (path) => { if (path === '.postman/api_a1') throw new Error('the read of .postman/api_a1 failed'); return tree[path as keyof typeof tree] ?? null; } };
    const raw = { connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }] };
    expect(await nestedContentDeclarations(raw, files).then(pairs, (err: Error) => err.message)).toBe('the read of .postman/api_a1 failed');
  });

  test('an index whose files are config: nothing; an OpenAPI connector is not read as Postman', async () => {
    const files = version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('specs/api.yaml'), 'specs/api.yaml': 'openapi: 3.0.0\ninfo: {title: x, version: "1"}\npaths: {}\n' });
    expect(await nestedContentDeclarations({ connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }] }, files)).toEqual([]);
    expect(await nestedContentDeclarations({ connectors: [{ slug: 'crm', provider: 'openapi', spec: '.postman/api' }] }, version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('memory/a.yaml') }))).toEqual([]);
  });
});

describe('module imports of tools and pi packages', () => {
  test('a relative import into content, followed through a config module; a workspace and a Drive path', async () => {
    const files = version({
      'tools/lookup.ts': "import { helper } from './lib/helper';\nimport data from '../memory/data.json';\nexport default helper;\n",
      'tools/lib/helper.ts': "export { x } from '../../apps/site/x.ts';\nexport const helper = 1;\n",
      'extensions/audit.ts': "import '/workspace/memory/hook.ts';\nimport '/drives/team/plan.ts';\nimport 'zod';\n",
    });
    const raw = { tools: { lookup: 'tools/lookup.ts' }, extensions: { audit: { pi: 'extensions/audit.ts' } } };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual([
      'extensions.audit.pi.imports /drives/team/plan.ts /drives/team/plan.ts',
      'extensions.audit.pi.imports memory/hook.ts /workspace/memory/hook.ts',
      'tools.lookup.imports apps/site/x.ts ../../apps/site/x.ts',
      'tools.lookup.imports memory/data.json ../memory/data.json',
    ]);
  });

  test('a pi package folder: each module in it; config imports, a package and a missing module: nothing', async () => {
    const files = version({
      'extensions/pkg/index.ts': "import './util';\nimport 'node:fs';\n",
      'extensions/pkg/util.ts': "import '../../memory/x';\n",
      'tools/clean.ts': "import { y } from './lib/y.js';\nimport './gone';\n",
      'tools/lib/y.ts': 'export const y = 1;\n',
    });
    expect(pairs(await nestedContentDeclarations({ extensions: { pkg: { pi: { source: 'extensions/pkg' } } } }, files))).toEqual(['extensions.pkg.pi.imports memory/x ../../memory/x']);
    expect(await nestedContentDeclarations({ tools: { clean: 'tools/clean.ts' } }, files)).toEqual([]);
  });

  test('a module whose name has a `:` is a file, not a URL: followed like any other, by a relative and by a /workspace path', async () => {
    const files = version({
      'tools/a/lookup.ts': "import '../../c:x.ts';\n",
      'tools/b/rooted.ts': "import '/workspace/c:y.ts';\n",
      'c:x.ts': "import './memory/secret.ts';\n",
      'c:y.ts': "import './apps/site/secret.ts';\n",
    });
    expect(pairs(await nestedContentDeclarations({ tools: { lookup: 'tools/a/lookup.ts', rooted: 'tools/b/rooted.ts' } }, files))).toEqual([
      'tools.lookup.imports memory/secret.ts ./memory/secret.ts',
      'tools.rooted.imports apps/site/secret.ts ./apps/site/secret.ts',
    ]);
  });

  test('an import cycle ends', async () => {
    const files = version({ 'tools/a.ts': "import './b';\n", 'tools/b.ts': "import './a';\nimport '../memory/z';\n" });
    expect(pairs(await nestedContentDeclarations({ tools: { a: 'tools/a.ts' } }, files))).toEqual(['tools.a.imports memory/z ../memory/z']);
  });
});

/**
 * A chain of `count` tool modules, `tools/m000.ts` → `tools/m001.ts` → …; the
 * last imports `../memory/helper.ts`, workspace content.
 */
function chain(count: number): Record<string, string> {
  const name = (i: number) => `m${String(i).padStart(3, '0')}`;
  const tree: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    tree[`tools/${name(i)}.ts`] = i + 1 < count ? `import './${name(i + 1)}.ts';\n` : "import { helper } from '../memory/helper.ts';\nexport default helper;\n";
  }
  return tree;
}

describe('the module bound fails closed (A4.9 round 2)', () => {
  test(`${MAX_NESTED_MODULES} modules: every one is checked, and the import of the last into content is found`, async () => {
    const refs = await nestedContentDeclarations({ tools: { chain: 'tools/m000.ts' } }, version(chain(MAX_NESTED_MODULES)));
    expect(pairs(refs)).toEqual(['tools.chain.imports memory/helper.ts ../memory/helper.ts']);
  });

  test(`${MAX_NESTED_MODULES + 1} modules: NestedCheckTooLargeError naming the bound and the first module not checked, with what was found before it`, async () => {
    const files = version(chain(MAX_NESTED_MODULES + 1));
    const error = await nestedContentDeclarations({ tools: { chain: 'tools/m000.ts' } }, files).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(NestedCheckTooLargeError);
    const tooLarge = error as NestedCheckTooLargeError;
    expect([tooLarge.unit, tooLarge.bound, tooLarge.module, tooLarge.found]).toEqual(['modules', MAX_NESTED_MODULES, 'tools/m500.ts', []]);
    expect(tooLarge.message).toContain('500');
    expect(tooLarge.message).toContain('tools/m500.ts');
  });

  test('a module two tools share counts once: two roots over the same 500 modules are checked', async () => {
    const refs = await nestedContentDeclarations({ tools: { a: 'tools/m000.ts', b: 'tools/m001.ts' } }, version(chain(MAX_NESTED_MODULES)));
    expect(pairs(refs)).toEqual(['tools.a.imports memory/helper.ts ../memory/helper.ts', 'tools.b.imports memory/helper.ts ../memory/helper.ts']);
  });
});

describe('the walk follows what the release builder follows, within the compile read budget (A4.9 round 3)', () => {
  test('an extensionless module the version holds is followed: its import into content is found', async () => {
    const files = version({
      'tools/lookup.ts': "import './bin/helper';\nexport default 1;\n",
      'tools/bin/helper': "import '../../memory/secret.md';\n",
    });
    expect(pairs(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files))).toEqual(['tools.lookup.imports memory/secret.md ../../memory/secret.md']);
  });

  test('a JSON module is shipped, never parsed: an import-looking line in it names nothing', async () => {
    const files = version({ 'tools/lookup.ts': "import data from './data.json';\nexport default data;\n", 'tools/data.json': '{"import": "../memory/x"}' });
    expect(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files)).toEqual([]);
  });

  test(`a module over ${MAX_PARSED_MODULE_BYTES} bytes: NestedCheckTooLargeError naming the module, unread`, async () => {
    const big = `// ${'x'.repeat(MAX_PARSED_MODULE_BYTES)}\n`;
    const files = version({ 'tools/lookup.ts': "import './big.ts';\n", 'tools/big.ts': big });
    const error = (await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files).catch((err: unknown) => err)) as NestedCheckTooLargeError;
    expect(error).toBeInstanceOf(NestedCheckTooLargeError);
    expect([error.unit, error.bound, error.module]).toEqual(['module_bytes', MAX_PARSED_MODULE_BYTES, 'tools/big.ts']);
    expect(files.reads).not.toContain('tools/big.ts');
  });

  test('past the read budget the compile uses: NestedCheckTooLargeError naming the bound and the file past it', async () => {
    const tree = { 'tools/a.ts': "import './b.ts';\n// " + 'a'.repeat(60) + '\n', 'tools/b.ts': "import '../memory/x.md';\n// " + 'b'.repeat(60) + '\n' };
    const budget = readBudget(100);
    const files = nestedFilesOf(boundedFileReader(volume(tree), budget, nestedReadRefusal));
    const error = (await nestedContentDeclarations({ tools: { a: 'tools/a.ts' } }, files).catch((err: unknown) => err)) as NestedCheckTooLargeError;
    expect(error).toBeInstanceOf(NestedCheckTooLargeError);
    expect([error.unit, error.bound, error.module]).toEqual(['bytes', 100, 'tools/b.ts']);
    expect(error.message).toContain('100 bytes');
  });

  test('within the budget the same reader checks every module', async () => {
    const tree = { 'tools/a.ts': "import './b.ts';\n", 'tools/b.ts': "import '../memory/x.md';\n" };
    const files = nestedFilesOf(boundedFileReader(volume(tree), readBudget(10_000), nestedReadRefusal));
    expect(pairs(await nestedContentDeclarations({ tools: { a: 'tools/a.ts' } }, files))).toEqual(['tools.a.imports memory/x.md ../memory/x.md']);
  });
});

describe("the walk reads a tool's folders as the builder's `folders` scope does (A4.9 round 4)", () => {
  test("an un-imported module in a tool's folder that imports memory/: found under the tool's key", async () => {
    const files = version({
      'tools/lookup.ts': 'export default 1;\n',
      'tools/helper.ts': "import '../memory/x.md';\n",
    });
    expect(pairs(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files))).toEqual(['tools.lookup.imports memory/x.md ../memory/x.md']);
  });

  test('a module under a sub-folder of a tool folder, and the folder of a file the tool imports, are read too', async () => {
    const files = version({
      'tools/lookup.ts': "import '../lib/a.ts';\n",
      'tools/deep/nested.ts': "import '../../memory/deep.md';\n",
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': "import '../apps/site/x.ts';\n",
    });
    expect(pairs(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files))).toEqual([
      'tools.lookup.imports apps/site/x.ts ../apps/site/x.ts',
      'tools.lookup.imports memory/deep.md ../../memory/deep.md',
    ]);
  });

  test("a code file outside every tool's folder, and one beside a tool at the repository root, are not read: the builder takes no root folder", async () => {
    const files = version({
      'lookup.ts': 'export default 1;\n',
      'root-helper.ts': "import './memory/x.md';\n",
      'tools/lookup.ts': 'export default 1;\n',
      'scripts/helper.ts': "import '../memory/x.md';\n",
    });
    expect(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts', root: 'lookup.ts' } }, files)).toEqual([]);
    expect(files.reads).not.toContain('root-helper.ts');
    expect(files.reads).not.toContain('scripts/helper.ts');
  });
});

/** `files` whose listing of `folder` (only the `recursive` one, when given) fails, as a refused or faulted store call does. */
function refusing(files: NestedFiles, folder: string, recursive?: boolean): NestedFiles {
  return {
    ...files,
    list: async (at, deep) => {
      if (at === folder && (recursive === undefined || deep === recursive)) throw new Error(`the listing of ${at} was refused`);
      return files.list(at, deep);
    },
  };
}

describe('a listing or a read the version refuses fails the walk closed (A4.9 round 5)', () => {
  test.each([
    ['the folder an import resolves in', { extensions: { pkg: { pi: 'pkgs/a/index.ts' } } }, { 'pkgs/a/index.ts': "import './lib/helper';\n", 'pkgs/a/lib/helper.ts': "import '../../../memory/x.md';\n" }, 'pkgs/a/lib', false],
    ["a tool's folder", { tools: { lookup: 'tools/lookup/index.ts' } }, { 'tools/lookup/index.ts': 'export default 1;\n', 'tools/lookup/helper.ts': "import '../../memory/x.md';\n" }, 'tools/lookup', true],
    ['a pi package folder', { extensions: { pkg: { pi: { source: 'pkgs/a' } } } }, { 'pkgs/a/index.ts': "import '../../memory/x.md';\n" }, 'pkgs/a', true],
  ] as Array<[string, Record<string, unknown>, Record<string, string>, string, boolean]>)('%s: the walk throws the refusal, never reads it as an empty folder', async (_name, raw, tree, folder, recursive) => {
    expect(await nestedContentDeclarations(raw, version(tree)).then(pairs)).toHaveLength(1);
    expect(await nestedContentDeclarations(raw, refusing(version(tree), folder, recursive)).then(pairs, (err: Error) => err.message)).toBe(`the listing of ${folder} was refused`);
  });

  test('through the save reader: a read of a listed file that fails throws, never reads as a missing file', async () => {
    const reader = volume({ 'tools/lookup.ts': "import './helper.ts';\n", 'tools/helper.ts': "import '../memory/x.md';\n" });
    const failing: VersionReader = { ...reader, read: async (path) => { if (path === 'tools/helper.ts') throw new Error('the read of tools/helper.ts failed'); return reader.read(path); } };
    const files = nestedFilesOf(boundedFileReader(failing, readBudget(10_000), nestedReadRefusal));
    expect(await nestedContentDeclarations({ tools: { lookup: 'tools/lookup.ts' } }, files).then(pairs, (err: Error) => err.message)).toBe('the read of tools/helper.ts failed');
  });

  test('through the save reader: a listing of the folder a read is sized from that fails throws', async () => {
    const reader = volume({ 'evals/job.yaml': 'tasks:\n  - memory/tasks\n' });
    const failing: VersionReader = { ...reader, list: async (folder, recursive) => { if (folder === 'evals') throw new Error('the listing of evals was refused'); return reader.list(folder, recursive); } };
    const files = nestedFilesOf(boundedFileReader(failing, readBudget(10_000), nestedReadRefusal));
    expect(await nestedContentDeclarations({ evals: { nightly: { config: 'evals/job.yaml' } } }, files).then(pairs, (err: Error) => err.message)).toBe('the listing of evals was refused');
  });

  test('through the save reader: a file the version does not hold is absent and a missing folder lists empty, with no error', async () => {
    const files = nestedFilesOf(boundedFileReader(volume({ 'tools/lookup.ts': "import './gone';\n" }), readBudget(10_000), nestedReadRefusal));
    const raw = { tools: { lookup: 'tools/lookup.ts', missing: 'tools/none.ts' }, evals: { nightly: { config: 'evals/none.yaml' } }, extensions: { pkg: { pi: { source: 'pkgs/none' } } } };
    expect(await nestedContentDeclarations(raw, files)).toEqual([]);
  });
});


/**
 * The walk of a config save reads the modules it already knows of together
 * (`NestedFiles.ahead`): one storage read at a time took seconds of every
 * change request merge. Reading ahead decides nothing.
 */
describe('modules read ahead', () => {
  const TOOLS = 24;
  const wide = () =>
    Object.fromEntries(Array.from({ length: TOOLS }, (_, i) => [`tools/pack/t${String(i).padStart(2, '0')}.ts`, i === TOOLS - 1 ? "import '../../memory/x';\n" : 'export {};\n']));
  const raw = { tools: { pack: 'tools/pack/t00.ts' } };

  /** `tree` as a volume that logs its reads and how many ran at once; `fail` names a path whose read fails. */
  function counted(tree: Record<string, string>, fail?: string) {
    const inner = volume(tree);
    const seen = { reads: [] as string[], live: 0, peak: 0 };
    const reader: VersionReader = {
      list: inner.list,
      read: async (path) => {
        seen.reads.push(path);
        seen.peak = Math.max(seen.peak, ++seen.live);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        seen.live--;
        if (path === fail) throw new Error(`the read of ${path} failed`);
        return inner.read(path);
      },
    };
    return { reader, seen };
  }
  const walk = (reader: VersionReader, max: number, ahead: boolean) =>
    nestedContentDeclarations(raw, nestedFilesOf(boundedFileReader(reader, readBudget(max), nestedReadRefusal), { ahead })).then(pairs, (err: Error) => `${err.name}: ${err.message}`);

  test('the modules of a tool folder are read together, at most 8 at once, each once, with the same answer', async () => {
    const one = counted(wide());
    const many = counted(wide());
    const expected = await walk(one.reader, 100_000, false);
    expect(await walk(many.reader, 100_000, true)).toEqual(expected);
    expect(expected).toEqual(['tools.pack.imports memory/x ../../memory/x']);
    expect([one.seen.peak, many.seen.peak]).toEqual([1, 8]);
    expect([...many.seen.reads].sort()).toEqual(Object.keys(wide()).sort());
  });

  test('past the shared byte bound: the same refusal, and nothing past the bound is read', async () => {
    const one = counted(wide());
    const many = counted(wide());
    const expected = await walk(one.reader, 100, false);
    expect(await walk(many.reader, 100, true)).toEqual(expected);
    expect(expected).toContain('NestedCheckTooLargeError');
    expect([...many.seen.reads].sort()).toEqual([...one.seen.reads].sort());
  });

  test('a read that fails ahead is read again by the walk, and its failure is the answer', async () => {
    const { reader } = counted(wide(), 'tools/pack/t05.ts');
    expect(await walk(reader, 100_000, true)).toBe('Error: the read of tools/pack/t05.ts failed');
  });

  test('a module too large to parse is refused unread', async () => {
    const { reader, seen } = counted({ ...wide(), 'tools/pack/t07.ts': 'x'.repeat(MAX_PARSED_MODULE_BYTES + 1) });
    expect(await walk(reader, 10_000_000, true)).toContain('tools/pack/t07.ts is larger');
    expect(seen.reads).not.toContain('tools/pack/t07.ts');
  });
});
