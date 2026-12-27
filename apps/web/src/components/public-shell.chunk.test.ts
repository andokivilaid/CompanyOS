import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/**
 * What every page downloads before it can hydrate: the client modules the root
 * layout and the marketing shell import statically. A signed-out landing pays
 * for all of it, so app-only code must sit behind a dynamic `import()`, which
 * this walk does not follow. One static import three files away brings all of
 * it back, and no file on the way looks wrong (KRTX-6110).
 */
const WEB = join(import.meta.dir, '../..');
const REPO = join(WEB, '../..');
const ENTRIES = [
  'src/app/[locale]/layout.tsx',
  // Next sends a layout's error boundary with the layout.
  'src/app/[locale]/error.tsx',
  'src/app/[locale]/(public)/(marketing)/marketing-shell.tsx',
  'instrumentation-client.ts',
];
/** The home page, and the hosts the root layout loads on every page after hydration. */
const HOME = [
  'src/app/[locale]/(public)/(marketing)/(home)/page.tsx',
  'src/components/announcements/maintenance-banner-host.tsx',
  'src/components/analytics/posthog-host.tsx',
  'src/components/analytics/route-change-tracker.tsx',
  'src/components/analytics/auth-event-tracker.tsx',
  'src/components/pwa/pwa-client.tsx',
];

/** App-only modules, or the root of a heavy app-only subtree. */
const APP_ONLY = [
  'apps/web/src/lib/utils/reset-client-state.ts', // the SDK's session stores
  'apps/web/src/lib/device-caches.ts',
  'apps/web/src/lib/analytics/replay-text.ts',
  'apps/web/src/features/auth/mfa-step-up.tsx',
  'apps/web/src/features/auth/sso-required.tsx',
  'apps/web/src/components/turn-attention-badge.tsx',
  'packages/ui/src/internal/lib/web-notifications.ts',
  'packages/ui/src/internal/stores/file-preview-store.ts',
  'packages/ui/src/primitives/menu-base.tsx',
];

/** The bundler drops a barrel's unused exports, so the walk follows only the names a file takes from one. */
const BARREL = /^packages\/[^/]+\/src\/(?:.+\/)?index\.tsx?$/;
const BRACES = /\b(?:import|export)\s*(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };

type Import = { path: string; dynamic: boolean; file?: string; names: string[] };
const read = new Map<string, Import[]>();

/** What a file imports: the repository file (when it is one) and the names it takes. */
function importsOf(id: string): Import[] {
  const known = read.get(id);
  if (known) return known;
  const source = readFileSync(join(REPO, id), 'utf8');
  const names = new Map<string, string[]>();
  for (const [, list, path] of source.matchAll(BRACES)) {
    names.set(path, [...(names.get(path) ?? []), ...list.split(/,|\bas\b/).map((name) => name.trim()).filter(Boolean)]);
  }
  const imports = transpilers[id.endsWith('.tsx') ? 'tsx' : 'ts']
    .scanImports(source)
    .filter(({ path, kind }) => /^(import-statement|dynamic-import)$/.test(kind) && !/\.(css|json|svg|woff2)$/.test(path))
    .map(({ path, kind }) => {
      let file: string | undefined;
      try {
        const resolved = relative(REPO, Bun.resolveSync(path, dirname(join(REPO, id))));
        if (/\.tsx?$/.test(resolved) && !resolved.includes('node_modules')) file = resolved;
      } catch {
        // `server-only` and Next's own aliases
      }
      return { path, dynamic: kind === 'dynamic-import', file, names: names.get(path) ?? [] };
    });
  read.set(id, imports);
  return imports;
}

/**
 * Every module the entries load, with the module it came from. An npm name is
 * `<library>#<name>`, or `#*` when a file takes it whole. `lazy` follows
 * `import()` too. It stops at a module that mounts its own `InteractionProvider`,
 * and at the UI host: a slot it fills renders inside the route that shows it.
 */
function walk(entries: string[], { lazy = false } = {}): Map<string, string | null> {
  const cameFrom = new Map<string, string | null>();
  const queue: string[] = [];
  const add = (id: string, from: string | null) => {
    if (cameFrom.has(id)) return;
    cameFrom.set(id, from);
    if (/\.tsx?$/.test(id) && !BARREL.test(id)) queue.push(id);
  };
  const addFrom = (file: string, names: string[] | 'all', from: string) => {
    add(file, from);
    if (!BARREL.test(file)) return;
    for (const inner of importsOf(file)) {
      if (inner.file && (names === 'all' || inner.names.some((name) => names.includes(name)))) addFrom(inner.file, names, file);
    }
  };
  for (const entry of entries) add(join('apps/web', entry), null);
  for (let id = queue.pop(); id; id = queue.pop()) {
    if (lazy && (mountsBoundary(id) || id === UI_HOST)) continue;
    for (const { path, dynamic, file, names } of importsOf(id)) {
      if (dynamic && !lazy) continue;
      if (file) addFrom(file, dynamic ? 'all' : names, id);
      else for (const name of names.length ? names : ['*']) add(`${path}#${name}`, id);
    }
  }
  return cameFrom;
}

const BOUNDARY = 'packages/ui/src/primitives/interaction-provider.tsx';
const UI_HOST = 'apps/web/src/components/kortix-ui-provider.tsx';
const mountsBoundary = (id: string) => importsOf(id).some(({ file }) => file === BOUNDARY);

const chainIn = (modules: Map<string, string | null>, id: string | null | undefined): string[] =>
  id ? [...chainIn(modules, modules.get(id)), id] : [];
const graph = walk(ENTRIES);

test('the walk reaches the shell, through both packages', () => {
  expect(graph.has('apps/web/src/features/providers/auth-provider.tsx')).toBe(true);
  expect(graph.has('apps/web/src/components/home/navbar.tsx')).toBe(true);
  expect(graph.has('packages/ui/src/internal/branding/branding-provider.tsx')).toBe(true);
});

for (const id of [...APP_ONLY, 'zod']) {
  test(`${id} stays out of every page's first load`, () => {
    expect(chainIn(graph, [...graph.keys()].find((key) => key === id || key.startsWith(`${id}#`)))).toEqual([]);
  });
}

/**
 * Two names the walk sees and the bundle does not pay for: Motion's on/off flag
 * is one object, and `LazyMotion` belongs to `UiProvider`, which the bundler
 * drops while the UI host mounts `UiHostProvider`. Mounting `UiProvider` there
 * brings 40 KB of the engine back.
 */
const FREE_OF_CHARGE = ['motion/react#MotionGlobalConfig', 'motion/react#LazyMotion'];

test('the home page loads no animation engine and no widget library', () => {
  const home = walk([...ENTRIES, ...HOME]);
  expect(home.has('apps/web/src/features/marketing/landing-hero/session-chat.tsx')).toBe(true);
  const engines = [...home.keys()].filter((id) => /^(motion|framer-motion|@base-ui)\b/.test(id) && !FREE_OF_CHARGE.includes(id));
  expect(engines.map((id) => chainIn(home, id).join(' > '))).toEqual([]);
  expect(importsOf(UI_HOST).flatMap(({ names }) => names)).not.toContain('UiProvider');
});

/**
 * `m.*` outside `InteractionProvider` never leaves its `initial` state: an
 * element that fades in stays invisible. The root layout does not mount the
 * provider, so the layout of every route that can render one must.
 */
test('every route that can render an m.* component has an InteractionProvider above it', () => {
  const app = join(WEB, 'src/app/[locale]');
  const files = [...new Bun.Glob('**/{page,layout,template,loading,error,not-found,default}.tsx').scanSync(app)];
  expect(files.length).toBeGreaterThan(200);
  const covered = files.filter((file) => file.endsWith('layout.tsx') && mountsBoundary(join('apps/web/src/app/[locale]', file)));
  const bare = files.filter((file) => !covered.some((layout) => `${dirname(file)}/`.startsWith(`${dirname(layout)}/`)));
  const broken = bare.flatMap((file) => {
    const reached = walk([join('src/app/[locale]', file)], { lazy: true });
    const animated = ['m', 'motion', 'Reorder', '*'].map((name) => `motion/react#${name}`).find((id) => reached.has(id));
    return animated ? [chainIn(reached, animated).join(' > ')] : [];
  });
  expect(broken).toEqual([]);
});
