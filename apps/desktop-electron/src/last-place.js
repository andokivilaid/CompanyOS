// Reopen where the person left off: the workspace page the window showed last,
// after a quit, a restart or an update. The tabs and the right panel are the
// web app's own (they persist in its storage); this is only the page.

const WORKSPACE_PAGE = /^\/workspaces\/(?!new(?:\/|$)|start(?:\/|$))[^/]+/;

/**
 * What to remember after a navigation: `{ origin, path }` on a workspace page,
 * null on a page that ends the visit (sign-in, home), so the next person to
 * sign in never lands on the last one's page. Undefined: keep what is saved.
 * No query and no hash: either can hold a one-time value.
 */
function placeAfter(url, appOrigin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.origin !== appOrigin) return undefined;
  if (WORKSPACE_PAGE.test(parsed.pathname)) return { origin: parsed.origin, path: parsed.pathname };
  if (parsed.pathname === '/auth' || parsed.pathname.startsWith('/auth/')) return null;
  return undefined;
}

/** The URL to load first: the saved place on this instance, else its home. */
function startUrl(place, appOrigin, homeUrl) {
  if (!place || place.origin !== appOrigin || typeof place.path !== 'string') return homeUrl;
  if (!WORKSPACE_PAGE.test(place.path) || place.path.includes('..') || place.path.includes('\\')) return homeUrl;
  return `${appOrigin}${place.path}`;
}

module.exports = { placeAfter, startUrl };
