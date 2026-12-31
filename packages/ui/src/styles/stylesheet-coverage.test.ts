import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The package ships every rule its components need. A rule a component
// depends on that lives only in apps/web's globals.css works in Kortix's app
// and silently does nothing in every other host (the composer placeholder,
// the slash hint, the streamed-word fade, the print masthead all did).

const PKG = join(import.meta.dir, '..', '..');
const SRC = join(PKG, 'src');
const WEB_GLOBALS = join(PKG, '..', '..', 'apps', 'web', 'src', 'app', 'globals.css');

/** Classes apps/web styles on purpose: the desktop shell's window geometry
 *  (CLAUDE.md "Desktop parity"). A library host has no native title bar. */
const HOST_HOOKS = new Set([
  'kx-auth-mobile-logo',
  'kx-below-titlebar',
  'kx-desktop-back',
  'kx-desktop-band-row',
  'kx-drive-tree-column',
  'kx-fullscreen-modal',
  'kx-project-sidebar-header',
  'kx-project-sidebar-titlebar',
  'kx-project-sidebar-toolbar',
  'kx-rail-corner',
  'kx-titlebar-band-height',
  'kx-titlebar-lead',
  'kx-titlebar-row',
  'kx-titlebar-safe-mt',
  'kx-titlebar-spacer',
  'kx-titlebar-tabs',
  'kx-titlebar-trail',
]);

function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, ext, out);
    else if (ext.test(name) && !name.includes('.test.')) out.push(path);
  }
  return out;
}

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const classSelectors = (css: string) =>
  new Set([...stripComments(css).matchAll(/\.((?:kx|kortix|composer)-[a-z0-9-]+)/g)].map((m) => m[1]));

const packageCss = walk(SRC, /\.css$/).map((f) => readFileSync(f, 'utf8')).join('\n');
const packageRules = classSelectors(packageCss);
const componentSource = walk(SRC, /\.tsx?$/).map((f) => readFileSync(f, 'utf8')).join('\n');

describe('stylesheet coverage', () => {
  test('no class a component writes is styled only by apps/web', () => {
    const webOnly = [...classSelectors(readFileSync(WEB_GLOBALS, 'utf8'))]
      .filter((name) => !HOST_HOOKS.has(name) && !packageRules.has(name))
      .filter((name) => new RegExp(`["'\` ]${name}["'\` ]`).test(componentSource));
    expect(webOnly).toEqual([]);
  });

  test('the prebuilt styles.css ships the print and component rules', () => {
    const dist = readFileSync(join(PKG, 'dist', 'styles.css'), 'utf8');
    for (const marker of [
      '[data-print-header]',
      '[data-print-passthrough]',
      'is-editor-empty',
      'kortix-slash-trigger',
      'kx-stream-word-in',
      'katex-display',
    ]) {
      expect(dist).toContain(marker);
    }
  });

  test('the committed styles.css matches src (run: pnpm --filter @kortix/ui build:styles)', () => {
    const run = spawnSync('node', [join(PKG, 'scripts', 'build-styles.mjs'), '--check'], {
      cwd: PKG,
      encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`);
    expect(run.stdout).toContain('build-styles: no drift');
  });

  test('a class only a test writes never reaches styles.css', () => {
    // The real entry and stylesheets in a throwaway package, so the probe
    // files never sit in the src/ another test scans.
    const probe = mkdtempSync(join(tmpdir(), 'kortix-ui-scan-'));
    const write = (file: string, className: string) => {
      const path = join(probe, 'src', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `export const probe = '${className}';\n`);
    };
    const build = () => {
      const run = spawnSync(
        join(PKG, 'node_modules', '.bin', 'tailwindcss'),
        ['-i', join(probe, 'scripts', 'styles-entry.css'), '-o', join(probe, 'styles.css'), '--minify'],
        { cwd: PKG, encoding: 'utf8' },
      );
      if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`);
      return readFileSync(join(probe, 'styles.css'), 'utf8');
    };
    try {
      cpSync(join(PKG, 'scripts', 'styles-entry.css'), join(probe, 'scripts', 'styles-entry.css'));
      cpSync(join(PKG, 'src', 'styles'), join(probe, 'src', 'styles'), {
        recursive: true,
        filter: (path) => !path.includes('.test.'),
      });
      symlinkSync(join(PKG, 'node_modules'), join(probe, 'node_modules'));
      write('primitives/card.tsx', 'pl-[7001px]');
      const productOnly = build();
      expect(productOnly).toContain('7001px');

      const testFiles = [
        'primitives/card.test.tsx',
        'primitives/card.test.ts',
        'primitives/card.spec.tsx',
        'primitives/card.spec.ts',
        'primitives/__tests__/card.tsx',
        'primitives/__fixtures__/card.tsx',
        'test-utils/card.tsx',
      ];
      testFiles.forEach((file, i) => write(file, `pl-[${8001 + i}px]`));
      const withTests = build();
      expect(testFiles.filter((_, i) => withTests.includes(`${8001 + i}px`))).toEqual([]);
      expect(withTests).toBe(productOnly);
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  });
});
