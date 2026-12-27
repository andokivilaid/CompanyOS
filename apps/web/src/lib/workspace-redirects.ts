/**
 * The redirects of the `/projects` → `/workspaces` move (2026-11-06,
 * Project → Workspace), for `next.config.ts` `redirects()`. Next applies the
 * first rule that matches, before the middleware runs, and keeps the query.
 *
 * Shipped desktop and mobile builds, emailed and Slack links and bookmarks
 * still open `/projects/…`, `/new` and `/admin/projects/…`: each lands on the
 * same path under `/workspaces` with a 308, also behind a locale prefix
 * (`/de/projects/<id>` → `/de/workspaces/<id>`). Mapping test:
 * `workspace-redirects.test.ts`.
 */
type Condition = { type: 'query' | 'header'; key: string; value: string };

export interface Redirect {
  source: string;
  destination: string;
  permanent: boolean;
  has?: Condition[];
  missing?: Condition[];
}

/**
 * The installed desktop shells (Electron, every build before the Workspaces
 * release) load only their own list of app paths in the window: `/projects`
 * and `/new`, never `/workspaces`. A server redirect to `/workspaces` fires the
 * shell's `will-redirect` gate, which opens the URL in the system browser and
 * leaves the window empty. Every shell sends the same UA token, so the web
 * cannot tell an old shell from a new one: the desktop shell keeps the old
 * paths, served in place.
 *
 *   - no `/projects` → `/workspaces` 308 for the shell (`missing` the UA);
 *   - an old `/projects/:id/<tab>` link redirects to its new page under
 *     `/projects` (an app path in every shell);
 *   - the middleware serves `/projects/…` and `/new` from the `/workspaces`
 *     pages ({@link workspacePathOfDesktopLegacy}) when it rewrites the
 *     request onto `app/[locale]`. A next.config rewrite cannot do it: it
 *     runs after the middleware and sees only `/en/projects/…`;
 *   - `DesktopLegacyPathSync` (client) then shows the `/workspaces` URL with
 *     `history.replaceState`, which no shell gates.
 *
 * Client navigations (Link, router.push) never reach the gate. Drop this once
 * every shell in use ships `/workspaces` in its list.
 */
export const DESKTOP_SHELL_UA = 'KortixDesktop';
/** A `has`/`missing` redirect condition that matches the desktop shell's user agent. */
export const DESKTOP_SHELL_HEADER: Condition = { type: 'header', key: 'user-agent', value: `.*${DESKTOP_SHELL_UA}.*` };

/** True for a request from the desktop shell. */
export function isDesktopShell(userAgent: string | null | undefined): boolean {
  return Boolean(userAgent?.includes(DESKTOP_SHELL_UA));
}

/** The path an installed desktop shell may load for `path`: `/workspaces…` → `/projects…`. Other paths are unchanged. */
export function desktopShellPath(path: string): string {
  return path.replace(/^\/workspaces(?=$|[/?#])/, '/projects');
}

/** The `/workspaces` path of a legacy desktop URL (`/projects…`, `/new`), or null when `path` is not one. */
export function workspacePathOfDesktopLegacy(path: string): string | null {
  if (/^\/projects(?=$|[/?#])/.test(path)) return path.replace(/^\/projects/, '/workspaces');
  if (/^\/new(?=$|[?#])/.test(path)) return path.replace(/^\/new/, '/workspaces/new');
  return null;
}

/**
 * For the desktop shell: each rule whose source is a legacy app path and whose
 * destination is a `/workspaces` page gets a twin that answers the shell with
 * the same page under `/projects`; the original rule skips the shell. A twin
 * that would redirect a path to itself is dropped: the rewrite serves it.
 */
function withDesktopShell(rules: Redirect[]): Redirect[] {
  return rules.flatMap((rule) => {
    const legacySource = /^\/(projects|new)(?=$|\/)/.test(rule.source);
    if (!legacySource || !/^\/workspaces(?=$|\/)/.test(rule.destination)) return [rule];
    const destination = desktopShellPath(rule.destination);
    const twin: Redirect[] = destination === rule.source || rule.source === '/new'
      ? []
      : [{ ...rule, destination, has: [...(rule.has ?? []), DESKTOP_SHELL_HEADER] }];
    return [...twin, { ...rule, missing: [...(rule.missing ?? []), DESKTOP_SHELL_HEADER] }];
  });
}

export function workspaceRedirects(locales: readonly string[]): Redirect[] {
  return withDesktopShell(workspaceRedirectTable(locales));
}

function workspaceRedirectTable(locales: readonly string[]): Redirect[] {
  const locale = `/:locale(${locales.join('|')})`;
  return [
    // Every workspace page moved from /projects to /workspaces (2026-11-06,
    // Project → Workspace). The rules below that rename a page under a
    // workspace run for both prefixes, so an old /projects/<id>/<old tab>
    // link lands on its final /workspaces page in one hop. The catch-alls
    // after them send every other /projects URL (bookmarks, emailed and
    // Slack links, shipped desktop and mobile builds) to the same path under
    // /workspaces with a 308, the query kept.
    ...(['/workspaces', '/projects'] as const).flatMap((prefix): Redirect[] => [
      // Capability tabs moved under /customize/ (2026-09-03). The old
      // top-level segments were shared in Slack, saved as bookmarks and baked
      // into agent transcripts, so every one keeps resolving. `agent` became
      // `agents`, `config` became `settings`; the rest kept their names.
      // Review has its own route; keep retired Customize links working.
      {
        source: `${prefix}/:id/customize/review`,
        destination: '/workspaces/:id/review',
        permanent: false,
      },
      // Agents moved again on 2026-11-08, into Workspace settings
      // (`/admin/agents`): Customize is that panel now. The old top-level
      // `/agent` is an Agent's own page again (2026-12-21, below).
      {
        source: `${prefix}/:id/customize/agents/:path*`,
        destination: '/workspaces/:id/settings/agents/:path*',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/agents`,
        destination: '/workspaces/:id/settings/agents',
        permanent: false,
      },
      // An Agent's page moved from `/bot` to `/agent` (2026-12-21): the
      // product says Agent everywhere. Links in Slack, iMessage and email,
      // bookmarks and open tabs keep working.
      {
        source: `${prefix}/:id/bot/:path*`,
        destination: '/workspaces/:id/agent/:path*',
        permanent: false,
      },
      {
        source: `${prefix}/:id/bot`,
        destination: '/workspaces/:id/agent',
        permanent: false,
      },
      // The project-wide libraries and settings have one home, Project admin
      // (`/workspaces/:id/admin/<section>`, 2026-10-27); Agents joined it on
      // 2026-11-08. Every older address lands there in one hop: the
      // top-level tabs, their `/customize/` successors, and the Project admin
      // `?section=` form.
      {
        source: `${prefix}/:id/config`,
        destination: '/workspaces/:id/settings/general',
        permanent: false,
      },
      {
        source: `${prefix}/:id/:tab(skills|connectors|triggers|models|secrets)`,
        destination: '/workspaces/:id/admin/:tab',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/:tab(skills|tools|extensions|drives|triggers|models|secrets)`,
        destination: '/workspaces/:id/admin/:tab',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/connectors/:path*`,
        destination: '/workspaces/:id/settings/connectors/:path*',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/reminders`,
        destination: '/workspaces/:id/settings/triggers',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/repo`,
        destination: '/workspaces/:id/settings/code',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/settings`,
        has: [{ type: 'query', key: 'section', value: '(?<section>[a-z-]+)' }],
        destination: '/workspaces/:id/admin/:section',
        permanent: false,
      },
      {
        source: `${prefix}/:id/customize/settings`,
        destination: '/workspaces/:id/settings/general',
        permanent: false,
      },
      {
        source: `${prefix}/:id/:prefix(customize|admin)/apps`,
        destination: '/workspaces/:id/apps',
        permanent: false,
      },
      // Backends became Apps (2026-10-09), and a migrated
      // App keeps its backend's id. The retired Backends pages and the
      // Customize tab land on the Apps page, the one with an id opening that App.
      ...[`${prefix}/:id/backends`, `${prefix}/:id/customize/backends`].flatMap((retired) => [
        { source: `${retired}/:appId`, destination: '/workspaces/:id/apps?app=:appId', permanent: false },
        { source: retired, destination: '/workspaces/:id/apps', permanent: false },
      ]),
      // The calendar was removed (2026-12-04). Its page, a notification's
      // `?item=` link and the desktop tab land on the workspace home.
      { source: `${prefix}/:id/calendar`, destination: '/workspaces/:id', permanent: false },
    ]),
    // `/new` (the create page) is `/workspaces/new` now.
    { source: '/new', destination: '/workspaces/new', permanent: true },
    { source: '/projects', destination: '/workspaces', permanent: true },
    { source: '/projects/:path*', destination: '/workspaces/:path*', permanent: true },
    { source: '/admin/projects', destination: '/admin/workspaces', permanent: true },
    { source: '/admin/projects/:path*', destination: '/admin/workspaces/:path*', permanent: true },
    // A locale-prefixed app URL (`/de/projects/<id>`) keeps its locale.
    ...(['', '/admin'] as const).flatMap((area) => [
      { source: `${locale}${area}/projects`, destination: `/:locale${area}/workspaces`, permanent: true },
      { source: `${locale}${area}/projects/:path*`, destination: `/:locale${area}/workspaces/:path*`, permanent: true },
    ]),
    { source: `${locale}/new`, destination: '/:locale/workspaces/new', permanent: true },
  ];
}

/**
 * Runs in <head> before hydration. An installed desktop shell loads `/projects…`
 * and `/new` (served from the `/workspaces` pages by the middleware, see
 * {@link workspacePathOfDesktopLegacy}); this shows the `/workspaces` URL with
 * `history.replaceState`, so the App Router hydrates on the canonical path
 * (usePathname reads `/workspaces/…`). A same-document URL change fires no
 * shell navigation gate. Other browsers never see these paths (308).
 */
export const DESKTOP_LEGACY_PATH_SCRIPT = `
(function() {
  try {
    var l = window.location, p = l.pathname, n = null;
    if (/^\\/projects(?=$|\\/)/.test(p)) n = p.replace(/^\\/projects/, '/workspaces');
    else if (p === '/new') n = '/workspaces/new';
    if (n) window.history.replaceState(window.history.state, '', n + l.search + l.hash);
  } catch (e) {}
})();
`.trim();
