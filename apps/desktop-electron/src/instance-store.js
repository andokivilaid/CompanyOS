// Where the desktop shell keeps its Kortix instance choice — Node fs, no Electron.
//
//   <userData>/frontend_url            the chosen URL; absent = the default
//   <userData>/instance_setup_pending  a new profile that has not chosen yet
//
// The URL the app loads: frontend_url, then KORTIX_DESKTOP_URL, then the build
// default. frontend_url is one line — the same contract as the Tauri shell.

const fs = require('node:fs');
const path = require('node:path');

const OVERRIDE_FILE = 'frontend_url';
const SETUP_PENDING_FILE = 'instance_setup_pending';
// Finder and Electron's single-instance lock write these into a fresh profile
// directory; they are never prior user app state.
const IGNORED_PROFILE_ENTRIES = new Set([
  '.DS_Store',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
]);

/**
 * @param {{ dir: string, envUrl?: string, defaultUrl: string }} config
 *   `dir` is the profile (userData); `envUrl` is KORTIX_DESKTOP_URL.
 */
function createInstanceStore({ dir, envUrl, defaultUrl }) {
  const overridePath = path.join(dir, OVERRIDE_FILE);
  const pendingPath = path.join(dir, SETUP_PENDING_FILE);

  let overrideLoaded = false;
  let cachedOverride = null;
  let cachedAppUrl = null;
  let cachedOrigin = null;
  let cachedHomeUrl = null;

  function clearDerivedCache() {
    cachedAppUrl = null;
    cachedOrigin = null;
    cachedHomeUrl = null;
  }

  /** Drop the in-memory cache so the next read hits disk (tests, external edits). */
  function resetCache() {
    overrideLoaded = false;
    cachedOverride = null;
    clearDerivedCache();
  }

  /** The saved URL, or null. Cached in memory after first read; updated on save(). */
  function override() {
    if (overrideLoaded) return cachedOverride;
    overrideLoaded = true;
    try {
      cachedOverride = fs.readFileSync(overridePath, 'utf8').trim() || null;
    } catch {
      cachedOverride = null;
    }
    return cachedOverride;
  }

  /** The URL when nothing is saved. */
  function baseUrl() {
    return envUrl || defaultUrl;
  }

  /** The URL the app loads. */
  function appUrl() {
    if (cachedAppUrl !== null) return cachedAppUrl;
    cachedAppUrl = override() || baseUrl();
    return cachedAppUrl;
  }

  /** Parsed origin of `appUrl()`, cached alongside it, or null if malformed. */
  function appOrigin() {
    if (cachedOrigin !== null) return cachedOrigin || null;
    try {
      cachedOrigin = new URL(appUrl()).origin;
    } catch {
      cachedOrigin = '';
    }
    return cachedOrigin || null;
  }

  /**
   * What launch and Go ▸ Home load. Every preset and the build default name
   * `/workspaces` (older builds saved `/projects`), the list; the site root is where the web app sends a
   * signed-in browser into the project it had open last. Any other saved path
   * is the user's choice and stays.
   */
  function homeUrl() {
    if (cachedHomeUrl !== null) return cachedHomeUrl;
    const current = appUrl();
    let url;
    try {
      url = new URL(current);
    } catch {
      cachedHomeUrl = current; // the load fails and did-fail-load offers the chooser
      return cachedHomeUrl;
    }
    if (/^\/(?:workspaces|projects)\/?$/.test(url.pathname)) url.pathname = '/';
    cachedHomeUrl = url.toString();
    return cachedHomeUrl;
  }

  /**
   * Mark a profile that no earlier launch used, so the chooser asks. Call
   * before anything writes into `dir`: Electron's single-instance lock writes
   * SingletonLock, and Chromium fills the profile on ready.
   * @returns {boolean} whether the profile was marked
   */
  function markIfNewProfile() {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      // An unreadable profile must never block launch behind a prompt.
      if (e?.code !== 'ENOENT') return false;
      entries = [];
    }
    if (!entries.every((name) => IGNORED_PROFILE_ENTRIES.has(name))) return false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(pendingPath, `${new Date().toISOString()}\n`, 'utf8');
      return true;
    } catch (e) {
      console.warn(`[kortix] could not mark the first launch: ${e}`);
      return false;
    }
  }

  /** Should the app ask? Only a marked profile where nothing has chosen a URL. */
  function needsSetup() {
    return fs.existsSync(pendingPath) && !override() && !envUrl;
  }

  /**
   * Save a choice from any entry point (chooser, menu, web bridge). The marker
   * goes only after the URL is saved, so a failed save asks again.
   * @param {import('./instance-rules').InstanceChoice} choice
   * @returns {string | null} the error, or null
   */
  function save(choice) {
    try {
      if (choice.kind === 'custom') {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(overridePath, choice.url, 'utf8');
        overrideLoaded = true;
        cachedOverride = choice.url.trim() || null;
      } else {
        fs.rmSync(overridePath, { force: true });
        overrideLoaded = true;
        cachedOverride = null;
      }
      clearDerivedCache();
      fs.rmSync(pendingPath, { force: true });
      return null;
    } catch (e) {
      return String(e);
    }
  }

  return { override, baseUrl, appUrl, appOrigin, homeUrl, markIfNewProfile, needsSetup, save, resetCache };
}

module.exports = { createInstanceStore, OVERRIDE_FILE, SETUP_PENDING_FILE };
