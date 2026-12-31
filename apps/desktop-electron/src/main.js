// Kortix desktop shell — Electron main process.
//
// A thin native wrapper around the remote web app: window sizing, the kortix://
// deep-link auth flow, a navigation gate (logged-in product + auth pages in-app;
// everything else in the user's real browser), the frontend-URL menu (the dev
// preset switcher, or the one "Change Kortix Instance…" entry on production
// builds), and the native bridge (zoom / open-external / window controls /
// frontend-url override).
//
// Why Electron: a prior Tauri/WKWebView shell routed EVERY navigation —
// including cross-origin IFRAME loads — through one hook, so embedded overlays
// (a third-party connect iframe) got punted to the system browser and failed
// with "Must be inside iframe". Electron's will-navigate fires for the top
// frame only, so iframes "just work", and real popups (OAuth) keep a working
// window.opener. We expose the same `KortixDesktop` UA token + a
// `window.__TAURI__` bridge shape (see preload.js) so the web app's desktop
// bridge (apps/web/src/lib/desktop.ts) runs UNCHANGED.

const { app, BrowserWindow, Menu, Notification, ShareMenu, dialog, shell, ipcMain, nativeImage, nativeTheme, safeStorage, clipboard, ClipboardItem, crashReporter, globalShortcut, powerMonitor, session } = require('electron');
const path = require('node:path');

// Name comes from the bundle (productName): "Kortix" for prod, "Kortix Dev" for
// dev builds. Per-name data dir so dev + prod coexist without sharing a session,
// and so we never inherit another "Kortix" app's stale Chromium state (per-site
// zoom / GPU cache) — a real cause of blurry rendering. `${name} Desktop` keeps
// us off the bare "Kortix" Application Support folder.
// KORTIX_DESKTOP_USER_DATA points a launch at an isolated profile (automated
// runs, side-by-side test sessions) without touching the real one.
app.setPath(
  'userData',
  process.env.KORTIX_DESKTOP_USER_DATA || path.join(app.getPath('appData'), `${app.getName()} Desktop`),
);

// Single-instance lock FIRST — before loading Sentry, updater, or startup
// helpers — so a second launch (incl. a kortix:// deep link on Windows/Linux
// where the URL arrives as an argv) exits immediately without paying cold-boot
// require costs.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  boot();
}

function boot() {
const fs = require('node:fs');
const {
  configureAutoUpdater,
  setupAutoUpdates,
  checkForUpdatesInteractive,
  installUpdate,
  pageGone,
  pageUpdateState,
} = require('./updater');
const { createSerializedFileWriter } = require('./state-writer');
const { showMessage } = require('./message-box');
const basicAuth = require('./basic-auth');
const { needsMainWindow, revealMainWindow, shouldAllowPreventedUnload } = require('./lifecycle-rules');
const { createDeepLinkInbox } = require('./deep-link-inbox');
const { menuContextForUrl, copyableUrl, TAB_MENU_IDS, HIDDEN_TAB_MENU_IDS } = require('./menu-state');
const { PANEL_TOGGLE_COMMAND, forwardsPanelToggle } = require('./panel-shortcut');
const { decidePopup, isAllowedPopupNavigation } = require('./popup-rules');
const { backgroundForTheme, normalizeChoice, normalizeTheme } = require('./theme-state');
const { DEFAULT_ZOOM_FACTOR, MIN_HEIGHT, MIN_WIDTH, normalizeZoomFactor, restoreWindowState } = require('./window-state');
const { buildFrontendMenu } = require('./frontend-menu');
const { FILE_MENU_IDS, buildAppMenuTemplate, fileMenuState } = require('./app-menu');
const { createNativeFiles } = require('./native-files');
const { createNativeNotifications } = require('./native-notifications');
const { copyFileToClipboard, copyText } = require('./clipboard-file');
const { installSendTo, sendToFiles, sendToShortcut } = require('./send-to');
const { placeAfter, startUrl } = require('./last-place');
const { EMPTY, appPath, dockMenuTemplate, jumpListTasks, normalizeActivity, workMenuItems } = require('./shell-activity');
const { appUserModelId, resolveChannel } = require('./update-channel');
const { openInstanceChooser, focusInstanceChooser } = require('./instance-chooser');
const { explainNetError, hostOf, normalizeInstanceUrl } = require('./instance-rules');
const { createInstanceStore } = require('./instance-store');
const { isConfiguredAppUrl, isTrustedAppSender } = require('./native-sender');
const { isAppPath, isPreviewHost, isStripeHostedPage } = require('./nav-rules');
const { rendererGoneDetail, rendererGoneNeedsRecovery, watchHeapUse } = require('./renderer-recovery');
const { ignoreClosedOutput, setupCrashTelemetry } = require('./crash-telemetry');
const { takeNativeCrash } = require('./native-crash');
const { NAVIGATION_SHORTCUTS, historyTarget } = require('./navigation');
const {
  DESKTOP_CHROME_CSS,
  WIN_TITLEBAR,
  configureNativeWindowControls,
  macTrafficLightPosition,
  winTitleBarOverlay,
} = require('./window-chrome');
const { setupComputer } = require('./computer-tray');
const { setAttentionBadge } = require('./attention-badge');
const { isWayland, setupQuickEntry } = require('./quick-entry');
const { installMediaPermissionPolicy } = require('./media-permission');
const { attachContextMenu } = require('./context-menu');
const { SHORTCUTS, shortcutLabel } = require('./quick-entry-rules');

ignoreClosedOutput();
const { kortixDesktopSentryDsn, kortixUpdateChannel } = require('../package.json');
const reportCrash = setupCrashTelemetry({
  app,
  channel: kortixUpdateChannel,
  dsn: process.env.KORTIX_DESKTOP_SENTRY_DSN || kortixDesktopSentryDsn,
});
// Dumps stay on this computer. A page crash reads its address out of its dump and deletes them
// all; a crash of any other process leaves one until then, or until the next start.
const crashDumps = app.getPath('crashDumps');
if (reportCrash) {
  takeNativeCrash(crashDumps, null);
  crashReporter.start({ uploadToServer: false });
}

/* ─── Config ──────────────────────────────────────────────────────────── */

// A packaged app has no build-time env at runtime, so CI bakes the target URL
// into package.json (electron-builder --config.extraMetadata.kortixDefaultUrl).
// Dev builds → dev.kortix.com; prod → kortix.com.
function bakedDefaultUrl() {
  try {
    return require('../package.json').kortixDefaultUrl || null;
  } catch {
    return null;
  }
}

// Default target URL precedence:
//   1. KORTIX_DESKTOP_DEFAULT_URL env (local dev convenience)
//   2. value baked into package.json at build time (CI dev vs prod)
//   3. production kortix.com
// A runtime KORTIX_DESKTOP_URL / the Frontend-URL menu still overrides this.
const DEFAULT_URL = process.env.KORTIX_DESKTOP_DEFAULT_URL || bakedDefaultUrl() || 'https://kortix.com/workspaces';

// The update channel baked into the bundle decides whether the frontend-URL
// menu is the developer preset switcher or the single production
// "Change Kortix Instance…" entry (frontend-menu.js).
const CHANNEL = resolveChannel(require('../package.json'));
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId(appUserModelId(CHANNEL));

const URL_SCHEME = 'kortix';
// Matches DESKTOP_UA_TOKEN in packages/ui/src/internal/lib/desktop.ts and the
// KortixDesktop check in apps/web/src/middleware.ts.
const UA_TOKEN = 'KortixDesktop/0.1.0';

// net::ERR_ABORTED — a navigation replaced by another one, not a failure.
const ERR_ABORTED = -3;

/* ─── Kortix instance (frontend URL) ──────────────────────────────────────
   instance-store.js owns userData/frontend_url (the self-hosting override),
   the first-launch marker, and URL precedence: saved URL → KORTIX_DESKTOP_URL
   → DEFAULT_URL. A new profile is marked HERE, at module load, because the
   single-instance lock at the bottom of this file writes into userData. */

const instanceStore = createInstanceStore({
  dir: app.getPath('userData'),
  envUrl: process.env.KORTIX_DESKTOP_URL,
  defaultUrl: DEFAULT_URL,
});
instanceStore.markIfNewProfile();

/**
 * Is this auth challenge coming from the exact origin we load the app from?
 * Anything else — an iframe, a sandbox preview, an attacker page returning 401
 * Basic — must never be answered with our shared credential.
 * @param {{ host?: string, port?: number }} authInfo
 */
function isAppOriginChallenge(authInfo) {
  let target;
  try {
    target = new URL(instanceStore.appUrl());
  } catch {
    return false;
  }
  if (!authInfo.host || authInfo.host !== target.hostname) return false;
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  return !authInfo.port || authInfo.port === targetPort;
}

/* ─── Window and shell-state persistence ───────────────────────────────── */

function statePath() {
  return path.join(app.getPath('userData'), 'window_state.json');
}

function readWindowState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return null;
  }
}

const windowStateWriter = createSerializedFileWriter(statePath);
/** Active zoom factor, restored on launch and updated by set_zoom IPC. */
let currentZoomFactor = DEFAULT_ZOOM_FACTOR;
/** Triggered by set_zoom to persist zoomFactor alongside window bounds. */
let scheduleMainWindowPersist = null;

function writeWindowState(state) {
  windowStateWriter.write(JSON.stringify(state));
}

function themePath() {
  return path.join(app.getPath('userData'), 'theme.json');
}

// Which light and which dark palette the web app's interface theme uses. Only
// the launch background depends on it; nativeTheme needs just the mode.
let themeChoice = normalizeChoice();
const themeWriter = createSerializedFileWriter(themePath);

function readTheme() {
  try {
    const stored = JSON.parse(fs.readFileSync(themePath(), 'utf8'));
    themeChoice = normalizeChoice(stored.palettes);
    const theme = normalizeTheme(stored.theme);
    themeWriter.seed(JSON.stringify({ theme, palettes: themeChoice }));
    return theme;
  } catch {
    return 'system';
  }
}

function writeTheme(theme, choice) {
  themeWriter.write(JSON.stringify({ theme: normalizeTheme(theme), palettes: normalizeChoice(choice) }));
}

function flushDirtyStateSync() {
  windowStateWriter.flushSync();
  themeWriter.flushSync();
}

/** Window background and, on Windows, the caption-button glyphs follow the theme. */
function syncWindowTheme() {
  const background = currentBackgroundColor();
  for (const win of [mainWindow, splashWindow, ...extraWindows]) {
    if (!win || win.isDestroyed()) continue;
    win.setBackgroundColor(background);
  }
  if (process.platform === 'win32') {
    for (const win of appWindows()) win.setTitleBarOverlay(winTitleBarOverlay(nativeTheme.shouldUseDarkColors));
  }
}

function currentBackgroundColor() {
  return backgroundForTheme(
    nativeTheme.themeSource,
    nativeTheme.shouldUseDarkColors,
    themeChoice,
  );
}

/* ─── Navigation gate (port of lib.rs) ───────────────────────────────────── */

// `isPreviewHost` and `isAppPath` live in nav-rules.js, where a test keeps the
// route list equal to the web middleware's DESKTOP_ALLOWED_ROUTES.
/**
 * Should `urlStr` render inside the desktop window? (Top-frame navigations
 * only — iframes are never gated, which is the whole point: an embedded
 * connect overlay loads in-app instead of failing "Must be inside iframe".)
 */
function shouldLoadInApp(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (u.protocol === `${URL_SCHEME}:`) return true; // deep links
  // Supabase GoTrue auth service (e.g. supa.kortix.com/auth/v1/authorize, or a
  // *.supabase.co project): the OAuth hand-off, NOT one of our own /auth pages.
  // It MUST open in the user's real browser — Google/GitHub reject embedded
  // webviews, and the post-OAuth `kortix://auth/callback` bounce only works from
  // a real browser tab. Our own pages (/auth/callback, /auth/login) live on the
  // configured app origin and still load in-app via isAppPath below.
  if (u.pathname.startsWith('/auth/v1/')) return false;
  const host = u.hostname;
  if (isPreviewHost(host)) return true;
  if (isStripeHostedPage(u)) return true;
  // Navigation and native commands share the configured frontend origin.
  if (isConfiguredAppUrl(urlStr, instanceStore.appUrl()) && isAppPath(u.pathname)) return true;
  return false;
}

/* ─── Deep links (kortix://) ──────────────────────────────────────────────
   The OS hands us `kortix://auth/callback?code=…` after OAuth completes in the
   user's browser (also email magic links). Translate the path onto the loaded
   origin and navigate the webview there; the web app then runs its existing
   /auth/callback flow inside the desktop session. */

function translateDeepLink(deepLink) {
  let incoming;
  try {
    incoming = new URL(deepLink);
  } catch {
    return null;
  }
  if (incoming.protocol !== `${URL_SCHEME}:`) return null;

  let target;
  try {
    target = new URL(instanceStore.appUrl());
  } catch {
    return null;
  }
  // kortix://auth/callback?code=…  →  <appUrl>/auth/callback?code=…
  // For custom schemes the "host" is the first path segment.
  const host = incoming.hostname || '';
  let p = `/${host}${incoming.pathname}`.replace(/\/+$/, '');
  if (p === '') p = '/';
  target.pathname = p;
  target.search = incoming.search;
  return target.toString();
}

function handleDeepLink(deepLink) {
  const target = translateDeepLink(deepLink);
  if (!target || !mainWindow) return;
  mainWindow.webContents
    .executeJavaScript(`window.location.replace(${JSON.stringify(target)})`)
    .catch((error) => console.warn('[kortix] deep link not delivered:', error?.message ?? error));
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

/* ─── Windows ─────────────────────────────────────────────────────────────*/

/** @type {BrowserWindow | null} */
let mainWindow = null;

/** Every kortix:// link goes through this one inbox (src/deep-link-inbox.js). */
const deepLinks = createDeepLinkInbox({
  deliver: handleDeepLink,
  // Not during first-launch setup, where the chooser is the only window.
  canOpenWindow: () => app.isReady() && needsMainWindow(mainWindow) && !instanceStore.needsSetup(),
  openWindow: () => openMainWindow(),
});
/** @type {BrowserWindow | null} */
let splashWindow = null;

// Wire window getters synchronously during startup (without requiring
// electron-updater) so menu-driven "Check for Updates…" works even before
// startPostShowWork() runs or during the instance chooser.
configureAutoUpdater({
  getSplashWindow: () => splashWindow,
  getMainWindow: () => mainWindow,
  notifyPage: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('kortix:update', state);
  },
});

/** Windows the person opened beside the main one ("Open in New Window"). */
const extraWindows = new Set();
/** Every window that shows the app itself, the main one first. */
const appWindows = () => [mainWindow, ...extraWindows].filter((win) => win && !win.isDestroyed());
/** The app window in front, else the main one. */
function frontWindow() {
  const focused = BrowserWindow.getFocusedWindow();
  return appWindows().find((win) => win === focused) ?? (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
}

/** Downloads, and copies of a file for the system (src/native-files.js). */
const nativeFiles = createNativeFiles({
  platform: process.platform,
  app,
  shell,
  clipboard,
  fs,
  // What the pointer carries: the system's own icon for the file type.
  fileIcon: (filePath) =>
    app
      .getFileIcon(filePath, { size: 'normal' })
      .catch(() => nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'tray', 'tray.png'))),
  popupShare: (filePath, window) => new ShareMenu({ filePaths: [filePath] }).popup({ window }),
  copyFile: (filePath) => copyFileToClipboard(filePath, { platform: process.platform, clipboard, ClipboardItem }),
  getWindow: frontWindow,
});

/** System notifications with a reason, answered from the notification (src/native-notifications.js). */
const nativeNotifications = createNativeNotifications({
  platform: process.platform,
  Notification,
  isLocked: () => powerMonitor.getSystemIdleState(1) === 'locked',
});

/** What the Dock menu, the jump list and the tray list (src/shell-activity.js). */
let shellActivity = EMPTY;
/** The page's open file per window (`webContents.id`), for the File menu. */
const openFiles = new Map();
/** The page to reopen on the next launch (src/last-place.js). */
let lastPlace = readWindowState()?.lastPlace ?? null;
/** This computer as a Kortix account (computer-tray.js). Set once the app is ready. */
let computerShell = null;
/** The global-shortcut prompt bar (quick-entry.js). Set once the app is ready. */
let quickEntry = null;

function launchSize() {
  // ~85% of the primary display, clamped to [1280,1700] × [820,1080] — same as
  // lib.rs. Falls back to 1440×920 if the display can't be queried.
  try {
    const { screen } = require('electron');
    const wa = screen.getPrimaryDisplay().workAreaSize;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    return {
      width: clamp(Math.round(wa.width * 0.85), 1280, 1700),
      height: clamp(Math.round(wa.height * 0.85), 820, 1080),
    };
  } catch {
    return { width: 1440, height: 920 };
  }
}

function restoredWindowState() {
  const { screen } = require('electron');
  const saved = readWindowState();
  const restored = restoreWindowState(saved, screen.getAllDisplays(), screen.getPrimaryDisplay(), launchSize());
  return { ...restored, zoomFactor: normalizeZoomFactor(saved?.zoomFactor) };
}

let postShowStarted = false;
let postShowTimer = null;
function startPostShowWork() {
  if (postShowStarted) return;
  postShowStarted = true;
  if (postShowTimer) {
    clearTimeout(postShowTimer);
    postShowTimer = null;
  }
  // Kick off the background update check (no-ops on dev/unsigned builds).
  // Getters because both windows are recreated on macOS re-activate.
  setupAutoUpdates({
    getSplashWindow: () => splashWindow,
    getMainWindow: () => mainWindow,
  });
  // Tray + state watch. Deferred until after the window shows, so a slow status
  // or subprocess spawn never contends with initial HTML/JS load.
  computerShell?.start();
}
function schedulePostShowWork(delayMs) {
  if (postShowStarted) return;
  if (postShowTimer) clearTimeout(postShowTimer);
  postShowTimer = setTimeout(startPostShowWork, delayMs);
}

function createSplash(restored = restoredWindowState()) {
  // Same size + center as the main window so swapping splash → app is seamless
  // (no jump in size or position, no white flash).
  const { bounds } = restored;
  splashWindow = new BrowserWindow({
    ...bounds,
    frame: false,
    resizable: false,
    movable: false,
    show: true,
    hasShadow: true,
    backgroundColor: currentBackgroundColor(),
    title: 'Kortix CompanyOS',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  splashWindow.loadFile(path.join(__dirname, '..', 'assets', 'splash.html'));
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function dismissSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.destroy();
  }
  splashWindow = null;
}

/**
 * What a window showing the app may load, and where everything else opens:
 * the same gate for the main window and every extra one.
 */
function guardContent(win) {
  // Navigation gate — top-frame only. Anything that isn't a logged-in product/
  // auth page or a sandbox preview opens in the user's real browser. Iframes
  // are NOT gated and load freely in-app.
  const gateTopNavigation = (event, url) => {
    if (shouldLoadInApp(url)) return;
    event.preventDefault();
    shell.openExternal(url);
  };
  win.webContents.on('will-navigate', gateTopNavigation);
  // `will-navigate` does not fire for a server redirect (an in-app route that
  // 30x-redirects to another site). Without this the app window, which has no
  // address bar, would render that site as if it were Kortix.
  win.webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) gateTopNavigation(event, url);
  });

  // window.open(...) / <a target="_blank">.
  //
  // This is the crux of why Electron beats Tauri for the connectors flow.
  // Connector sign-in (and other OAuth flows) opens the provider in a REAL
  // popup and relies on `window.opener` + postMessage back into the page. Tauri
  // forces `window.open` to return `null` (everything is punted to the system
  // browser, no second window can exist) → the sign-in reports its popup as
  // blocked. Here we ALLOW genuine popups as child windows so the
  // popup → OAuth → postMessage-back handshake completes like a normal browser,
  // and only send plain "open in new tab" links to the system browser.
  win.webContents.setWindowOpenHandler(({ url, disposition, features }) => {
    const decision = decidePopup({ url, disposition, features });
    if (decision === 'popup') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          minimizable: false,
          fullscreenable: false,
          backgroundColor: currentBackgroundColor(),
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (decision === 'external') shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('did-create-window', (child) => {
    const keepPopupNavigationSafe = (event, url) => {
      if (isAllowedPopupNavigation(url)) return;
      event.preventDefault();
    };
    child.webContents.on('will-navigate', keepPopupNavigationSafe);
    child.webContents.on('will-redirect', keepPopupNavigationSafe);
  });
}

/** Open an app page in a window of its own, beside the main one. */
function openExtraWindow(target) {
  const appOrigin = instanceStore.appOrigin();
  if (!target || !appOrigin) return false;
  const isMac = process.platform === 'darwin';
  const base = frontWindow()?.getNormalBounds();
  const win = new BrowserWindow({
    width: Math.max(MIN_WIDTH, Math.min(1100, base?.width ?? 1100)),
    height: Math.max(MIN_HEIGHT, Math.min(820, base?.height ?? 820)),
    ...(base ? { x: base.x + 40, y: base.y + 40 } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    backgroundColor: currentBackgroundColor(),
    title: 'Kortix CompanyOS',
    ...(isMac
      ? { titleBarStyle: 'hidden', trafficLightPosition: macTrafficLightPosition() }
      : process.platform === 'win32'
        ? { titleBarStyle: 'hidden', titleBarOverlay: winTitleBarOverlay(nativeTheme.shouldUseDarkColors) }
        : { autoHideMenuBar: true }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      zoomFactor: currentZoomFactor,
      backgroundThrottling: false,
    },
  });
  extraWindows.add(win);
  const { id } = win.webContents;
  configureNativeWindowControls(win, isMac);
  if (process.platform === 'win32') watchAltForAppMenu(win);
  watchPanelToggleInFrames(win);
  guardContent(win);
  attachContextMenu(win.webContents, {
    Menu,
    shell,
    clipboard,
    getWindow: () => win,
    saveAs: () => nativeFiles.invoke('file_expect_download', { saveAs: true }),
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('dom-ready', () => win.webContents.insertCSS(DESKTOP_CHROME_CSS).catch(() => {}));
  win.webContents.on('did-navigate', () => setOpenFile(id, null));
  win.on('enter-full-screen', () => win.webContents.send('kortix:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('kortix:fullscreen', false));
  win.on('focus', refreshFileMenu);
  win.on('closed', () => {
    extraWindows.delete(win);
    setOpenFile(id, null);
  });
  win.loadURL(`${appOrigin}${target}`).catch(() => {});
  return true;
}

/** The file open in a window, or null. The File menu follows the window in front. */
function setOpenFile(webContentsId, file) {
  if (file) openFiles.set(webContentsId, { link: file.link === true, print: file.print === true });
  else openFiles.delete(webContentsId);
  refreshFileMenu();
}

/** Turn the File menu's file rows on for the window in front. */
function refreshFileMenu() {
  const menu = Menu.getApplicationMenu();
  const win = frontWindow();
  if (!menu) return;
  const state = fileMenuState((win && openFiles.get(win.webContents.id)) ?? null);
  for (const id of FILE_MENU_IDS) {
    const item = menu.getMenuItemById(id);
    if (item) item.enabled = state[id];
  }
  const keep = menu.getMenuItemById('kx-window-keep-on-top');
  if (keep) keep.checked = Boolean(win?.isAlwaysOnTop());
}

/** Open an app page in the main window, from the Dock menu, the tray or a drop. */
function openInMainWindow(target) {
  if (needsMainWindow(mainWindow)) {
    lastPlace = { origin: instanceStore.appOrigin(), path: target.split('?')[0] };
    openMainWindow();
    return;
  }
  revealMainWindow(mainWindow);
  // The page routes there itself, so nothing reloads.
  mainWindow.webContents.send('kortix:command', `open:${target}`);
}

/** Redraw the Dock menu or the jump list, and the tray. */
function renderShellActivity() {
  if (process.platform === 'darwin') {
    app.dock?.setMenu(Menu.buildFromTemplate(dockMenuTemplate(shellActivity, openInMainWindow)));
  } else if (process.platform === 'win32') {
    app.setUserTasks(
      jumpListTasks(shellActivity, { program: process.execPath, iconPath: process.execPath, scheme: URL_SCHEME }),
    );
  }
  computerShell?.refreshTray?.();
}

function createMainWindow(restored = restoredWindowState()) {
  currentZoomFactor = restored.zoomFactor;

  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';

  // App icon for the taskbar/dock on Windows/Linux (macOS uses the bundled
  // .icns at package time). Missing file → Electron default icon.
  const winIcon = path.join(__dirname, '..', 'build', 'icon.png');

  mainWindow = new BrowserWindow({
    ...restored.bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false, // revealed on ready-to-show (splash covers the gap)
    backgroundColor: currentBackgroundColor(),
    title: 'Kortix CompanyOS',
    // macOS: hidden title bar, traffic lights centered in the title-bar band
    // the web app's first row shares with them. The band height and every
    // offset derived from it live in ONE table (window-chrome.js →
    // MAC_TITLEBAR); never re-hard-code a y here.
    ...(isMac
      ? {
          titleBarStyle: 'hidden',
          trafficLightPosition: macTrafficLightPosition(),
        }
      : {
          // Windows: no Win32 title bar and no menu-bar strip. The OS draws
          // only the caption buttons, over the page's own top row
          // (window-chrome.js → WIN_TITLEBAR). Linux keeps its native frame;
          // its menu bar shows on Alt.
          ...(isWindows
            ? {
                titleBarStyle: 'hidden',
                titleBarOverlay: winTitleBarOverlay(nativeTheme.shouldUseDarkColors),
              }
            : { autoHideMenuBar: true }),
          ...(fs.existsSync(winIcon) ? { icon: winIcon } : {}),
        }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Apply the persisted/default desktop zoom before first paint so the page
      // never rescales and reflows after hydration.
      zoomFactor: restored.zoomFactor,
      // Keep SSE reconnect heartbeats, streaming flush timers, and unread
      // attention badges responsive while agents execute in an occluded window.
      backgroundThrottling: false,
      // HTML5 drag/drop must reach the page (chat-input dropzone) — Electron
      // does this by default; no native interceptor to disable like Tauri.
    },
  });

  // Keep one canonical set of controls. Web-rendered traffic lights could
  // coexist with native buttons after focus/reload transitions.
  configureNativeWindowControls(mainWindow, isMac);

  // Windows has no menu bar (frameless windows draw none). A lone Alt press
  // opens the application menu under the title bar instead, as Alt does in
  // every Windows app with a menu bar.
  if (isWindows) watchAltForAppMenu(mainWindow);

  // ⌘I from inside a cross-origin iframe (the session's Browser preview)
  // never reaches the page, so the shell forwards it (KRTX-2944).
  watchPanelToggleInFrames(mainWindow);

  // Right-click: the menu every browser and text field has (KRTX-2555).
  attachContextMenu(mainWindow.webContents, {
    Menu,
    shell,
    clipboard,
    getWindow: () => mainWindow,
    saveAs: () => nativeFiles.invoke('file_expect_download', { saveAs: true }),
  });

  const syncRendererWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('kortix:fullscreen', mainWindow.isFullScreen());
  };

  // Reveal as soon as Chromium has a first frame painted (ready-to-show),
  // falling back to did-finish-load or the safety timeout if needed.
  let revealed = false;
  let safetyRevealTimer = null;
  const revealOnce = () => {
    if (revealed) return;
    revealed = true;
    if (safetyRevealTimer) {
      clearTimeout(safetyRevealTimer);
      safetyRevealTimer = null;
    }
    dismissSplash();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (restored.maximized) mainWindow.maximize();
    refreshNavigationMenu();
    mainWindow.show();
    mainWindow.focus();
    schedulePostShowWork(300);
  };
  mainWindow.once('ready-to-show', revealOnce);
  mainWindow.webContents.once('did-finish-load', () => {
    revealOnce();
    deepLinks.windowLoaded();
  });

  // Safety net: never leave the user staring at a hidden window if the load
  // stalls/errors — show it anyway after a grace period.
  safetyRevealTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      revealOnce();
    }
  }, 12_000);

  // Inject the drag-zone author style via Chromium's native insertCSS as soon
  // as the DOM is ready (no JS eval round-trip, no wait for subresources).
  mainWindow.webContents.on('dom-ready', () => {
    mainWindow?.webContents.insertCSS(DESKTOP_CHROME_CSS).catch(() => {});
    syncRendererWindowState();
  });

  // Persist the last normal bounds. Maximized/full-screen bounds are not valid
  // restore geometry. restoreWindowState() rejects off-screen saved positions.
  let lastNormalBounds = restored.bounds;
  let persistTimer = null;
  const persistWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
      lastNormalBounds = mainWindow.getBounds();
    }
    writeWindowState({
      bounds: lastNormalBounds,
      maximized: mainWindow.isMaximized(),
      zoomFactor: currentZoomFactor,
      lastPlace,
    });
  };
  const schedulePersist = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(persistWindowState, 200);
  };
  scheduleMainWindowPersist = schedulePersist;

  mainWindow.on('resize', schedulePersist);
  mainWindow.on('move', schedulePersist);
  mainWindow.on('maximize', persistWindowState);
  mainWindow.on('unmaximize', persistWindowState);
  mainWindow.on('enter-full-screen', () => mainWindow?.webContents.send('kortix:fullscreen', true));
  mainWindow.on('leave-full-screen', () => mainWindow?.webContents.send('kortix:fullscreen', false));
  mainWindow.on('close', persistWindowState);

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const response = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      message: 'Leave this page?',
      detail: 'You have unsaved changes. Leaving will discard them.',
    });
    if (shouldAllowPreventedUnload(response)) event.preventDefault();
    else sendDesktopCommand('window-close-cancelled');
  });

  // The page to reopen next time.
  const rememberPlace = (url) => {
    const place = placeAfter(url, instanceStore.appOrigin());
    if (place === undefined || place?.path === lastPlace?.path) return;
    lastPlace = place;
    schedulePersist();
  };

  guardContent(mainWindow);

  // Go menu state follows every committed navigation, including the App
  // Router's same-document ones.
  const contentsId = mainWindow.webContents.id;
  let pageProcess = null; // a dead page has no process id any more
  mainWindow.webContents.on('did-navigate', (_event, url) => {
    pageProcess = mainWindow.webContents.getOSProcessId();
    desktopTabsActive = false;
    refreshNavigationMenu();
    setOpenFile(contentsId, null);
    pageGone();
    rememberPlace(url);
  });
  mainWindow.on('focus', refreshFileMenu);
  // A new document starts with nothing unseen; its page re-sends the count.
  mainWindow.webContents.on('did-navigate', clearAttentionBadge);
  mainWindow.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    refreshNavigationMenu();
    rememberPlace(url);
  });

  // Electron ships no network error page: a dead app origin paints only the
  // window background. Offer to retry or pick another instance instead. Only
  // the main frame on the configured origin counts — a failing sandbox preview
  // is not an instance problem. ERR_ABORTED is a navigation replaced by another.
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED) return;
    if (!isConfiguredAppUrl(validatedURL, instanceStore.appUrl())) return;
    console.warn(`[kortix] ${validatedURL} did not load: ${errorDescription} (${errorCode}).`);
    dismissSplash();
    if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
    void changeInstance('unreachable', explainNetError(hostOf(validatedURL), errorDescription));
  });

  // A renderer that crashes, is killed, or runs out of memory leaves only the
  // window background: no page, no script, no in-app exit. Offer a way back.
  const takeHeapUse = watchHeapUse(mainWindow.webContents);
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!rendererGoneNeedsRecovery(details)) return;
    console.warn(`[kortix] renderer gone: ${details?.reason} (exit ${details?.exitCode}).`);
    // A page that cannot render must not be the page the next launch opens.
    lastPlace = null;
    schedulePersist();
    reportCrash?.('renderer', rendererGoneDetail(details, takeHeapUse(), takeNativeCrash(crashDumps, pageProcess)));
    if (!mainWindow || mainWindow.isDestroyed()) return;
    void dialog
      .showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Reload', 'Go Home'],
        defaultId: 0,
        cancelId: 0,
        message: 'Kortix stopped unexpectedly',
        detail: 'Reload to return to this page, or go home to your latest workspace.',
      })
      .then(({ response }) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (response === 1) goHome();
        else mainWindow.webContents.reload();
      });
  });

  mainWindow.on('closed', () => {
    if (persistTimer) clearTimeout(persistTimer);
    if (safetyRevealTimer) clearTimeout(safetyRevealTimer);
    if (scheduleMainWindowPersist === schedulePersist) scheduleMainWindowPersist = null;
    clearAttentionBadge();
    setOpenFile(contentsId, null);
    mainWindow = null;
    deepLinks.windowClosed();
    quickEntry?.close();
  });

  // did-fail-load reports failures; the rejected promise carries nothing more.
  mainWindow
    .loadURL(startUrl(lastPlace, instanceStore.appOrigin(), instanceStore.homeUrl()))
    .catch(() => {});
}

/**
 * Full-page load of the main window onto `url` (menu, IPC, instance chooser).
 * loadURL, not location.replace(): a window whose last load failed has no
 * document to run script in. History is cleared after the load — Back must not
 * return to the previous instance.
 */
function navigateMainWindow(url) {
  if (!mainWindow) return;
  const wc = mainWindow.webContents;
  wc.loadURL(url)
    .then(() => wc.navigationHistory.clear())
    .catch(() => {}); // did-fail-load reports failures
  mainWindow.focus();
}

/* ─── Back / Forward / Home ───────────────────────────────────────────────
   The window has no browser toolbar, so these are shell behaviour on every
   page — including pages the web app does not own (sandbox previews, a 401
   body, a render that threw). Policy lives in navigation.js. */

/** History index for one step, skipping entries the gate keeps out of the window. */
function mainHistoryTarget(direction) {
  const history = mainWindow?.webContents.navigationHistory;
  if (!history) return -1;
  if (direction === 'forward' && typeof history.canGoForward === 'function' && !history.canGoForward()) return -1;
  if (direction === 'back' && typeof history.canGoBack === 'function' && !history.canGoBack()) return -1;
  return historyTarget(history.getAllEntries(), history.getActiveIndex(), direction, shouldLoadInApp);
}

/**
 * @param {'back' | 'forward' | 'home'} direction
 * @returns {boolean} whether the window moved
 */
function navigateWindow(direction) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const wc = mainWindow.webContents;
  if (direction === 'home') {
    goHome();
    return true;
  }
  const index = mainHistoryTarget(direction);
  if (index < 0) return false;
  wc.navigationHistory.goToIndex(index);
  return true;
}

/**
 * The page's tab strip is mounted (preload `setTabsActive`, sent by
 * apps/web/src/features/desktop-tabs). A full page load resets it: the new
 * page reports again once its strip mounts.
 */
let desktopTabsActive = false;
/** Cached native MenuItem references from buildMenu() so refreshNavigationMenu avoids repeated lookups. */
let navMenuRefs = null;
/** Last applied navigation-menu state, used to skip no-op native menu writes. */
let lastNavMenuState = null;

/** Forward needs a history target; Back falls home when there is none. */
function refreshNavigationMenu() {
  if (!navMenuRefs) return;
  const url = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() || '' : '';
  const forwardEnabled = mainHistoryTarget('forward') >= 0;
  const context = menuContextForUrl(url, desktopTabsActive);
  const canCopy = copyableUrl(url) !== null;
  const prev = lastNavMenuState;
  if (
    prev &&
    prev.forwardEnabled === forwardEnabled &&
    prev.desktopTabsActive === desktopTabsActive &&
    prev.inProject === context.inProject &&
    prev.hasActiveTab === context.hasActiveTab &&
    prev.canCopy === canCopy
  ) {
    return;
  }
  if (!prev || prev.forwardEnabled !== forwardEnabled) {
    if (navMenuRefs.forward) navMenuRefs.forward.enabled = forwardEnabled;
  }
  if (!prev || prev.desktopTabsActive !== desktopTabsActive) {
    for (const { hidden, item } of navMenuRefs.tabs) {
      item.enabled = desktopTabsActive;
      item.visible = desktopTabsActive && !hidden;
    }
  }
  if (!prev || prev.inProject !== context.inProject) {
    if (navMenuRefs.newSession) navMenuRefs.newSession.enabled = context.inProject;
  }
  if (!prev || prev.hasActiveTab !== context.hasActiveTab) {
    // Off macOS the item stays on without a tab: Ctrl+W then closes the window.
    if (navMenuRefs.closeTab) {
      navMenuRefs.closeTab.enabled = context.hasActiveTab || process.platform !== 'darwin';
    }
  }
  if (!prev || prev.canCopy !== canCopy) {
    if (navMenuRefs.copyUrl) navMenuRefs.copyUrl.enabled = canCopy;
  }
  lastNavMenuState = {
    forwardEnabled,
    desktopTabsActive,
    inProject: context.inProject,
    hasActiveTab: context.hasActiveTab,
    canCopy,
  };
}

function sendDesktopCommand(command) {
  // The window in front takes it: a menu item acts on what the person sees.
  frontWindow()?.webContents.send('kortix:command', command);
}

/** Mod+W, as in a browser: a focused popup closes itself, the app window its tab. */
function closeTabOrWindow(window) {
  if (quickEntry?.dismissWindow(window)) return;
  if (window && window !== mainWindow) window.close();
  else if (lastNavMenuState?.hasActiveTab) sendDesktopCommand('close-tab');
  else mainWindow?.close();
}

/**
 * Go ▸ Back (Cmd/Ctrl+[). The shell has no browser toolbar, so without this a
 * page with no in-app exit is a dead end.
 *
 * History traversal must not land on an external URL. With nothing in-app
 * behind the page, Back goes home.
 */
function goBackInApp() {
  if (!mainWindow) return;
  const index = mainHistoryTarget('back');
  if (index < 0) goHome();
  else mainWindow.webContents.navigationHistory.goToIndex(index);
}

/** Go ▸ Home (Cmd/Ctrl+Shift+H): a full load of the app's home, from any page. */
function goHome() {
  navigateMainWindow(instanceStore.homeUrl());
}

/** Save a choice (menu, web bridge) and load the app onto it. Returns the save error, or null. */
function switchInstance(choice) {
  const error = instanceStore.save(choice);
  if (!error) {
    // The other windows show the previous instance, which is no longer trusted.
    for (const win of extraWindows) win.close();
    navigateMainWindow(instanceStore.homeUrl());
  }
  return error;
}

/** The instance chooser over the running app; a saved choice reloads the app. */
async function changeInstance(mode, error = null) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  if (await openInstanceChooser({ mode, error, parent, store: instanceStore })) {
    navigateMainWindow(instanceStore.homeUrl());
  }
}

/* ─── HTTP Basic credentials (dev/staging environment password) ────────────
   Policy is basicAuth.decideChallenge(); this section owns the side effects:
   the safeStorage-encrypted file userData/basic_auth.json, the per-session
   memory, the dialog window, and the "was that rejected?" bookkeeping. */

/** challenge key → { user, password } for this process lifetime. */
const sessionBasicCredentials = new Map();
/** challenge key → { source: 'env'|'stored'|'prompt', at } — last credential sent. */
const lastBasicAnswers = new Map();
/** challenge key → dialog promise; dedupes parallel challenges. */
const pendingBasicPrompts = new Map();

function basicAuthStorePath() {
  return path.join(app.getPath('userData'), 'basic_auth.json');
}

function readBasicAuthStore() {
  try {
    return basicAuth.parseStore(fs.readFileSync(basicAuthStorePath(), 'utf8'));
  } catch {
    return basicAuth.parseStore(null);
  }
}

function writeBasicAuthStore(store) {
  try {
    fs.mkdirSync(path.dirname(basicAuthStorePath()), { recursive: true });
    fs.writeFileSync(basicAuthStorePath(), basicAuth.serializeStore(store), {
      mode: 0o600,
    });
  } catch (e) {
    console.warn(`[kortix] could not write ${basicAuthStorePath()}: ${e}`);
  }
}

// ponytail: Electron 46 removes the synchronous safeStorage calls. The async ones stay
// pending on Linux while a locked keyring waits for its password, which would hang the sign-in: give them a timeout.
function canRememberBasicCredential() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/** Remembered credential for `host` — memory first, then the encrypted file. */
function loadBasicCredential(key) {
  const inMemory = sessionBasicCredentials.get(key);
  if (inMemory) return inMemory;
  const entry = basicAuth.lookupHost(readBasicAuthStore(), key);
  if (!entry || !canRememberBasicCredential()) return null;
  try {
    const password = safeStorage.decryptString(Buffer.from(entry.secret, 'base64'));
    const cred = { user: entry.user, password };
    sessionBasicCredentials.set(key, cred);
    return cred;
  } catch (e) {
    // Keychain changed / different user account — the blob is unreadable.
    console.warn(`[kortix] dropping unreadable saved credential for ${key}: ${e}`);
    writeBasicAuthStore(basicAuth.removeHost(readBasicAuthStore(), key));
    return null;
  }
}

function rememberBasicCredential(key, cred, persist) {
  sessionBasicCredentials.set(key, cred);
  if (!persist || !canRememberBasicCredential()) return;
  const secret = safeStorage.encryptString(cred.password).toString('base64');
  writeBasicAuthStore(
    basicAuth.upsertHost(readBasicAuthStore(), key, {
      user: cred.user,
      secret,
    }),
  );
}

function forgetBasicCredential(key) {
  sessionBasicCredentials.delete(key);
  lastBasicAnswers.delete(key);
  const store = readBasicAuthStore();
  const had = !!basicAuth.lookupHost(store, key);
  if (had) writeBasicAuthStore(basicAuth.removeHost(store, key));
  return had;
}

function forgetBasicCredentialForAppHost() {
  let target;
  try {
    target = new URL(instanceStore.appUrl());
  } catch {
    return;
  }
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const had = forgetBasicCredential(basicAuth.challengeKey({ host, port, isProxy: false }));
  dialog.showMessageBox({
    type: 'info',
    message: had
      ? `Forgot the saved environment password for ${host}.`
      : `No environment password is saved for ${host}.`,
    detail: had ? 'The next time this host asks, the sign-in dialog opens again.' : undefined,
  });
}

/**
 * Open the credential dialog. Resolves to { user, password, remember } or null
 * on cancel/close. Parallel challenges for one host share one dialog.
 */
function promptForBasicCredential({ key, host, realm, user, error }) {
  const pending = pendingBasicPrompts.get(key);
  if (pending) return pending;

  // The first challenge fires before the app has painted, while the main
  // window is still hidden behind the splash. Chrome shows its dialog over a
  // blank page; do the same — the dark main window is the parent.
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    dismissSplash();
    mainWindow.show();
  }

  const promise = new Promise((resolve) => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const win = new BrowserWindow({
      width: 400,
      height: 320,
      parent,
      modal: !!parent,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Sign in',
      backgroundColor: currentBackgroundColor(),
      webPreferences: {
        preload: path.join(__dirname, 'basic-auth-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setMenuBarVisibility(false);

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      console.log(`[kortix] Basic sign-in dialog for ${host}: ${result ? 'submitted' : 'cancelled'}.`);
      ipcMain.removeListener('kortix:basic-auth:submit', onSubmit);
      ipcMain.removeListener('kortix:basic-auth:cancel', onCancel);
      pendingBasicPrompts.delete(key);
      if (!win.isDestroyed()) win.destroy();
      resolve(result);
    };
    const fromThisDialog = (event) => !win.isDestroyed() && event.sender === win.webContents;
    const onSubmit = (event, payload) => {
      if (!fromThisDialog(event)) return;
      finish({
        user: String(payload?.user ?? '').trim() || basicAuth.DEFAULT_USER,
        password: String(payload?.password ?? ''),
        remember: Boolean(payload?.remember),
      });
    };
    const onCancel = (event) => {
      if (fromThisDialog(event)) finish(null);
    };
    ipcMain.on('kortix:basic-auth:submit', onSubmit);
    ipcMain.on('kortix:basic-auth:cancel', onCancel);
    win.on('closed', () => finish(null));

    win.webContents.once('did-finish-load', () => {
      win.webContents.send('kortix:basic-auth:init', {
        host,
        realm: realm || '',
        user,
        error,
        canRemember: canRememberBasicCredential(),
      });
      win.show();
    });
    win.loadFile(path.join(__dirname, '..', 'assets', 'basic-auth.html'));
  });
  pendingBasicPrompts.set(key, promise);
  return promise;
}

/** Answer one allowed Basic challenge (app origin: env/store/dialog; proxy: store/dialog). */
async function answerBasicChallenge(authInfo, callback) {
  const host = authInfo.host;
  const key = basicAuth.challengeKey(authInfo);
  const decision = basicAuth.decideChallenge({
    host,
    env: authInfo.isProxy
      ? undefined
      : {
          user: process.env.KORTIX_DESKTOP_BASIC_USER,
          password: process.env.KORTIX_DESKTOP_BASIC_PASSWORD,
        },
    stored: loadBasicCredential(key),
    lastAnswer: lastBasicAnswers.get(key) || null,
    now: Date.now(),
  });

  if (decision.action === 'answer') {
    console.log(`[kortix] Basic challenge from ${host}: answering from ${decision.source}.`);
    lastBasicAnswers.set(key, { source: decision.source, at: Date.now() });
    callback(decision.user, decision.password);
    return;
  }
  console.log(`[kortix] Basic challenge from ${host}: asking the user.`);

  if (decision.dropStored) {
    console.warn(`[kortix] ${host} rejected the saved environment password — forgetting it.`);
    forgetBasicCredential(key);
  }
  const result = await promptForBasicCredential({
    key,
    host,
    realm: authInfo.realm,
    user: decision.user,
    error: decision.error,
  });
  if (!result) {
    // Cancel → the request fails and the page renders the 401 body, same as
    // Chrome. For an app-origin challenge, a reload re-challenges. A proxy
    // response is not a navigation failure, so surface the shell's existing
    // Retry / change-instance screen instead of leaving the raw 407 page open.
    lastBasicAnswers.delete(key);
    callback();
    if (authInfo.isProxy) {
      void changeInstance(
        'unreachable',
        `Proxy sign-in for ${host} was cancelled. Try again to reconnect.`,
      );
    }
    return;
  }
  rememberBasicCredential(key, { user: result.user, password: result.password }, result.remember);
  lastBasicAnswers.set(key, { source: 'prompt', at: Date.now() });
  callback(result.user, result.password);
}

/* ─── Native menu (incl. the frontend-URL entry) ───────────────────────────*/

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const shortcuts = isMac ? NAVIGATION_SHORTCUTS.darwin : NAVIGATION_SHORTCUTS.other;

  // Dev builds keep the nested preset switcher (mirrors the Tauri "Frontend
  // URL" submenu). Production builds show ONE "Change Kortix Instance…" item
  // that opens the native chooser; frontend-menu.js owns the split.
  const frontendMenu = buildFrontendMenu({
    channel: CHANNEL,
    onPreset: (url) => switchInstance({ kind: 'custom', url }),
    onChange: () => void changeInstance('change'),
    onReset: () => switchInstance({ kind: 'default' }),
    onForgetPassword: () => forgetBasicCredentialForAppHost(),
  });
  const quickEntryShortcut = quickEntry?.shortcut() ?? { accelerator: null, registered: null };

  const template = buildAppMenuTemplate({
    platform: process.platform,
    appName: app.name,
    shortcuts,
    frontendMenu,
    quickEntry: {
      ...quickEntryShortcut,
      choices: SHORTCUTS.map((accelerator) => ({ accelerator, label: shortcutLabel(accelerator, process.platform) })),
    },
    on: {
      command: sendDesktopCommand,
      about: showAboutDialog,
      checkForUpdates: () => checkForUpdatesInteractive(),
      showQuickEntry: () => quickEntry?.show(),
      chooseQuickEntryShortcut,
      closeTab: closeTabOrWindow,
      closeWindow: (window) => (window ?? mainWindow)?.close(),
      back: () => goBackInApp(),
      forward: () => navigateWindow('forward'),
      home: () => navigateWindow('home'),
      copyUrl: () => {
        const url = copyableUrl(frontWindow()?.webContents.getURL() || '');
        if (url) copyText(clipboard, url);
      },
      keepOnTop: (on, window) => {
        const win = window ?? frontWindow();
        win?.setAlwaysOnTop(on, 'floating');
      },
    },
  });

  const appMenu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(appMenu);
  navMenuRefs = {
    forward: appMenu.getMenuItemById('kx-go-forward'),
    tabs: TAB_MENU_IDS.map((id) => ({
      hidden: HIDDEN_TAB_MENU_IDS.has(id),
      item: appMenu.getMenuItemById(id),
    })).filter((entry) => entry.item),
    newSession: appMenu.getMenuItemById('kx-file-new-session'),
    closeTab: appMenu.getMenuItemById('kx-file-close-tab'),
    copyUrl: appMenu.getMenuItemById('kx-go-copy-url'),
  };
  lastNavMenuState = null;
  refreshNavigationMenu();
}

/** Kortix ▸ About Kortix on Windows and Linux (macOS uses the native about panel). */
function showAboutDialog() {
  const options = {
    type: 'info',
    title: `About ${app.name}`,
    message: app.name,
    detail: `Version ${app.getVersion()}\nElectron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    buttons: ['OK'],
  };
  void showMessage(options, mainWindow);
}

/** Open the application menu as a popup at window point (x, y). */
function popupAppMenu(x = WIN_TITLEBAR.insetX, y = WIN_TITLEBAR.band) {
  const menu = Menu.getApplicationMenu();
  if (!menu || !mainWindow || mainWindow.isDestroyed()) return;
  menu.popup({ window: mainWindow, x, y });
}

/**
 * Alt pressed and released with no other key in between opens the
 * application menu. Alt+key chords (Alt+F4, Alt+Tab, Alt+Left) do not.
 */
function watchAltForAppMenu(win) {
  let altAlone = false;
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown') {
      altAlone = input.key === 'Alt' && !input.isAutoRepeat && !input.control && !input.shift && !input.meta;
      return;
    }
    if (input.type === 'keyUp' && input.key === 'Alt' && altAlone) {
      altAlone = false;
      popupAppMenu();
    }
  });
  win.on('blur', () => {
    altAlone = false;
  });
}

/** ⌘I / Ctrl+I in a subframe: the page's own handler cannot see it (panel-shortcut.js). */
function watchPanelToggleInFrames(win) {
  win.webContents.on('before-input-event', (event, input) => {
    if (!forwardsPanelToggle(input, win.webContents.focusedFrame)) return;
    event.preventDefault();
    sendDesktopCommand(PANEL_TOGGLE_COMMAND);
  });
}

/** Settings ▸ Preferences: the Quick Entry shortcut, its choices, and whether another app holds it. */
function quickEntryShortcutState() {
  const { accelerator, registered, wayland } = quickEntry?.shortcut() ?? { accelerator: null, registered: null, wayland: false };
  return {
    unsupported: wayland,
    shortcut: accelerator,
    inUse: Boolean(accelerator) && registered === false,
    choices: SHORTCUTS.map((value) => ({ value, label: shortcutLabel(value, process.platform) })),
  };
}

/** File ▸ Quick Entry Shortcut. A key another app holds stays selected, marked "(in use)". */
function chooseQuickEntryShortcut(accelerator) {
  if (!quickEntry) return;
  if (!quickEntry.setShortcut(accelerator)) {
    void dialog.showMessageBox({
      type: 'warning',
      message: `Could not use ${shortcutLabel(accelerator, process.platform)} for Quick Entry.`,
      detail: 'Another app uses it. Choose another shortcut in File ▸ Quick Entry Shortcut.',
    });
  }
  buildMenu();
}

/* ─── IPC: native bridge (consumed via the __TAURI__ shim in preload.js) ───*/

// The preload exposes the native bridge to whatever page is loaded in the main
// window — including sandbox-preview / tunnel content, which is untrusted
// (agent- or attacker-rendered). Only the Kortix app shell may drive privileged
// commands; otherwise a preview page could call e.g. set_frontend_url to
// permanently repoint the whole desktop app at an attacker origin. Derive the
// sender's current origin from the configured frontend URL. Custom frontends
// need the same bridge as kortix.com. Only the main frame of the main window
// (or of a window opened with "Open in New Window") may call it; embedded
// previews and sign-in popups do not inherit that trust.
function isTrustedSender(event) {
  try {
    return appWindows().some((win) => isTrustedAppSender(event, win.webContents, instanceStore.appUrl()));
  } catch {
    return false;
  }
}

function showAttentionBadge(count) {
  setAttentionBadge({ app, window: mainWindow, nativeImage, platform: process.platform }, count);
}

function clearAttentionBadge() {
  showAttentionBadge(0);
}

/** Commands only the main window's page may run; another window's call does nothing. */
const MAIN_WINDOW_COMMANDS = new Set([
  'set_badge_count',
  'set_shell_activity',
  'quick_entry_take',
  'quick_entry_set_target',
  'update_state',
]);

function registerIpc() {
  session.defaultSession.on('will-download', nativeFiles.onWillDownload);

  // Single funnel matching the Tauri `core.invoke(cmd, args)` contract so the
  // web app's existing calls (set_zoom / open_external / get_frontend_url /
  // set_frontend_url) work unchanged.
  ipcMain.handle('kortix:invoke', async (event, cmd, args = {}) => {
    if (!isTrustedSender(event)) {
      throw new Error('Unauthorized IPC sender');
    }
    if (nativeFiles.handles(cmd)) return nativeFiles.invoke(cmd, args, event.sender);
    // One window speaks for the app: the badge, Quick Entry, the Dock menu and
    // the update row belong to the main one.
    if (event.sender !== mainWindow?.webContents && MAIN_WINDOW_COMMANDS.has(cmd)) return null;
    switch (cmd) {
      case 'set_open_file':
        // The file the page shows, for the File menu: `{ link, print } | null`.
        setOpenFile(event.sender.id, args.file ?? null);
        return null;
      case 'open_window':
        return openExtraWindow(appPath(args.path));
      case 'focus_window': {
        // A click on a notification: the window comes to the front.
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) revealMainWindow(win);
        app.focus({ steal: true });
        return null;
      }
      case 'notify':
        // `{ shown }`. False: the system refused it, and the page shows its own.
        return { shown: await nativeNotifications.show(args, event.sender) };
      case 'notify_close':
        // Answered in the page: nothing waits any more.
        nativeNotifications.close(args.id);
        return null;
      case 'set_shell_activity':
        shellActivity = normalizeActivity(args.activity);
        renderShellActivity();
        return null;
      case 'update_state':
        return pageUpdateState();
      case 'update_install':
        return installUpdate();
      case 'login_item': {
        // Settings ▸ Preferences: open Kortix at login. Null where the system has no such setting.
        if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
        if (typeof args.openAtLogin === 'boolean') {
          app.setLoginItemSettings({ openAtLogin: args.openAtLogin });
          computerShell?.refreshTray?.();
        }
        return { openAtLogin: app.getLoginItemSettings().openAtLogin };
      }
      case 'set_zoom': {
        const scale = Math.min(3, Math.max(0.5, Number(args.scale) || 1));
        const wc = BrowserWindow.fromWebContents(event.sender)?.webContents;
        if (wc && Math.abs(wc.getZoomFactor() - scale) > 0.001) {
          wc.setZoomFactor(scale);
        }
        if (Math.abs(currentZoomFactor - scale) > 0.001) {
          currentZoomFactor = scale;
          scheduleMainWindowPersist?.();
        }
        return null;
      }
      case 'set_native_theme': {
        const theme = normalizeTheme(args.theme);
        themeChoice = normalizeChoice(args.palettes);
        nativeTheme.themeSource = theme;
        writeTheme(theme, themeChoice);
        syncWindowTheme();
        return null;
      }
      case 'open_external': {
        const url = String(args.url || '');
        // Only ever hand http(s) URLs to the OS shell — never file:, custom
        // schemes, or crafted protocol URLs. (Sender is already origin-gated
        // above; this is defense in depth, matching setWindowOpenHandler.)
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        return null;
      }
      case 'get_frontend_url':
        return instanceStore.appUrl();
      case 'set_frontend_url': {
        // Same URL rules as the instance chooser.
        const normalized = normalizeInstanceUrl(String(args.url || ''));
        if (!normalized.ok) throw new Error(normalized.error);
        // Page script must not repoint the shell on its own: a native dialog,
        // which no page can click, names the new origin first.
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          buttons: ['Switch', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          message: 'Switch Kortix to another server?',
          detail: `The app will load and trust ${new URL(normalized.url).origin}.`,
        });
        if (response !== 0) throw new Error('Switching the server was cancelled.');
        const saveError = switchInstance({
          kind: 'custom',
          url: normalized.url,
        });
        if (saveError) throw new Error(`Kortix could not save the URL: ${saveError}`);
        return null;
      }
      case 'show_app_menu': {
        // The title bar's menu button (Windows). x/y are the button's
        // bottom-left corner in page CSS px; the menu opens below it.
        const zoom = event.sender.getZoomFactor();
        popupAppMenu(Math.round((Number(args.x) || 0) * zoom), Math.round((Number(args.y) || 0) * zoom));
        return null;
      }
      case 'set_badge_count':
        // Finished turns the user has not seen yet (web TurnAttentionBadge).
        showAttentionBadge(args.count);
        return null;
      case 'quick_entry_take':
        // The prompt typed in the Quick Entry bar, once (null when none).
        return quickEntry?.take() ?? null;
      case 'quick_entry_set_target':
        // `{ projectId, name } | null`: where the web app will start the session.
        quickEntry?.setTarget(args.target);
        return null;
      case 'quick_entry_shortcut':
        return quickEntryShortcutState();
      case 'quick_entry_set_shortcut': {
        // Settings ▸ Preferences: one of SHORTCUTS, or null for off. Same path as the File menu.
        const next = args?.shortcut ?? null;
        if (next !== null && !SHORTCUTS.includes(next)) throw new Error('Unknown Quick Entry shortcut.');
        quickEntry?.setShortcut(next);
        buildMenu();
        return quickEntryShortcutState();
      }
      default:
        // computer_status / _connect / _pause / _resume / _disconnect / _open_logs.
        // Same trusted-sender gate as every command above.
        if (typeof cmd === 'string' && cmd.startsWith('computer_') && computerShell) {
          return computerShell.invoke(cmd, args);
        }
        throw new Error(`Unknown command: ${cmd}`);
    }
  });

  // One history step (preload.js: the mouse side buttons and the web app's
  // Back). Any page in the main window may ask: a history step is what its own
  // `history.back()` could do anyway, and the target is still chosen here.
  // Other windows (OAuth popups) may not. Resolves whether the window moved.
  ipcMain.handle('kortix:navigate', (event, direction) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    if (direction !== 'back' && direction !== 'forward') return false;
    return navigateWindow(direction);
  });

  // The web app's tab strip mounted or unmounted. Only the main window's page:
  // it decides which tab menu items the window shows.
  ipcMain.on('kortix:tabs-active', (event, active) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    const next = active === true;
    if (next === desktopTabsActive) return;
    desktopTabsActive = next;
    refreshNavigationMenu();
  });

  // Window controls (Tauri `getCurrentWindow().*`).
  ipcMain.handle('kortix:window', (event, action) => {
    if (!isTrustedSender(event)) {
      throw new Error('Unauthorized IPC sender');
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    switch (action) {
      case 'minimize':
        win.minimize();
        return null;
      case 'toggleMaximize':
        win.isMaximized() ? win.unmaximize() : win.maximize();
        return null;
      case 'close':
        win.close();
        return null;
      case 'isMaximized':
        return win.isMaximized();
      default:
        return null;
    }
  });
}

/* ─── User agent ──────────────────────────────────────────────────────────
   Strip "Electron" (Google blocks embedded-webview UAs) and the product token,
   append the KortixDesktop marker the web middleware + isDesktop() rely on. */

function applyUserAgent() {
  // Strip the Electron token and the product token (whatever the app is named —
  // "Kortix" or "Kortix Dev") before appending the stable KortixDesktop marker.
  const name = app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ua = app.userAgentFallback.replace(/\sElectron\/\S+/, '').replace(new RegExp(`\\s${name}\\/\\S+`), '');
  app.userAgentFallback = `${ua} ${UA_TOKEN}`;
}

/** Files dropped on the Dock icon, or sent from Explorer, waiting for the app window. */
let droppedFiles = [];
let droppedFilesTimer;

function takeFiles(paths) {
  if (!paths.length) return;
  droppedFiles.push(...paths);
  // macOS sends one event per file: take them together.
  clearTimeout(droppedFilesTimer);
  droppedFilesTimer = setTimeout(takeDroppedFiles, 150);
}

function takeDroppedFiles() {
  // Dropped on a closed app: the window comes first.
  if (!quickEntry) {
    droppedFilesTimer = setTimeout(takeDroppedFiles, 500);
    return;
  }
  const paths = droppedFiles;
  droppedFiles = [];
  quickEntry.attachFiles(paths);
}

/* ─── App lifecycle ───────────────────────────────────────────────────────*/

/** Show the app window, recreating it when only the tray is left. */
function openMainWindow() {
  if (needsMainWindow(mainWindow)) {
    const restored = restoredWindowState();
    createSplash(restored);
    createMainWindow(restored);
  } else {
    revealMainWindow(mainWindow);
  }
}

  // HTTP Basic challenges cover the app origin and authenticating proxies.
  // Dev/staging sit behind one shared origin credential — see apps/web/src/
  // middleware.ts, which answers 401 "Authentication required.".
  //
  // Chrome shows its own username/password dialog for these. Electron does NOT:
  // if nothing handles 'login' the request is simply cancelled, so the window
  // renders the bare 401 body with no way to get past it. That is exactly what
  // a dev build pointed at dev.kortix.com looked like before this handler.
  //
  // Origin order: KORTIX_DESKTOP_BASIC_PASSWORD env → credential remembered
  // for this host and port → a native-style dialog (assets/basic-auth.html).
  // Proxy order omits the app-origin environment credential. Proxy entries are
  // isolated by proxy host and port. Policy, including rejection detection, is
  // the pure decideChallenge() in src/basic-auth.js so it is unit-tested.
  //
  // A non-proxy credential is answered ONLY for the configured app origin.
  // Untrusted in-app content (sandbox previews, iframes) can point at any host,
  // and a 401 Basic challenge is all an attacker host needs to harvest it.
  app.on('login', (event, _webContents, _details, authInfo, callback) => {
    if (authInfo.scheme !== 'basic') return;
    if (!authInfo.isProxy && !isAppOriginChallenge(authInfo)) {
      console.warn(`[kortix] ignoring HTTP Basic challenge from ${authInfo.host} — not the app origin.`);
      event.preventDefault();
      callback();
      return;
    }
    event.preventDefault();
    answerBasicChallenge(authInfo, callback);
  });

  app.on('second-instance', (_event, argv) => {
    const deepLink = argv.find((a) => a.startsWith(`${URL_SCHEME}://`));
    takeFiles(sendToFiles(argv));
    // Running in the tray with no window (a paired computer): open one again.
    // Not during first-launch setup, where the chooser is the only window.
    const reopened = needsMainWindow(mainWindow) && app.isReady() && !instanceStore.needsSetup();
    if (reopened) openMainWindow();
    if (deepLink) deepLinks.receive(deepLink);
    revealMainWindow(mainWindow);
    // First launch: the chooser is the only window.
    focusInstanceChooser();
  });

  // macOS delivers deep links via open-url: at cold start, with the window
  // open, and with only the tray left (the inbox reopens the window).
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deepLinks.receive(url);
  });

  app.whenReady().then(async () => {
    // Overlap DNS + TCP + TLS handshake with window creation.
    const origin = instanceStore.appOrigin();
    if (origin) session.defaultSession.preconnect?.({ url: origin, numSockets: 4 });

    // Register kortix:// so the OS routes auth callbacks back to the app. An
    // isolated profile (a test run beside the real app) never takes the links
    // over: the registration is the machine's and outlives the run.
    if (process.env.KORTIX_DESKTOP_USER_DATA) {
      console.log('[kortix] isolated profile: kortix:// links stay with the installed app.');
    } else if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(URL_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(URL_SCHEME);
    }

    applyUserAgent();
    // Browser permissions: the app's own page gets what it uses, the microphone
    // included; previews and popups only harmless ones. See media-permission.js.
    installMediaPermissionPolicy(session.defaultSession, {
      appWebContents: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null),
      appUrl: () => instanceStore.appUrl(),
      onDenied: (url, permission) => console.warn('[permissions] refused', { url, permission }),
    });
    computerShell = setupComputer({
      channel: CHANNEL,
      appUrl: () => instanceStore.appUrl(),
      isConfiguredAppUrl,
      shouldLoadInApp,
      getMainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      openMainWindow,
      activityItems: () => workMenuItems(shellActivity, openInMainWindow),
      backgroundColor: currentBackgroundColor,
    });
    quickEntry = setupQuickEntry({
      dir: app.getPath('userData'),
      openMainWindow,
      getMainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      wayland: isWayland(process.platform, process.env),
    });
    // The machine's own folder, so an isolated or unpackaged run leaves it alone.
    if (app.isPackaged && !process.env.KORTIX_DESKTOP_USER_DATA) {
      installSendTo(
        sendToShortcut({ platform: process.platform, appData: app.getPath('appData'), appName: app.getName(), execPath: process.execPath }),
        shell,
      );
    }
    registerIpc();
    nativeTheme.themeSource = readTheme();
    nativeTheme.on('updated', syncWindowTheme);

    // First launch of a new profile: choose the instance before anything loads.
    if (instanceStore.needsSetup()) {
      buildMenu();
      if (!(await openInstanceChooser({ mode: 'setup', store: instanceStore }))) {
        app.quit();
        return;
      }
      const chosenOrigin = instanceStore.appOrigin();
      if (chosenOrigin && chosenOrigin !== origin) {
        session.defaultSession.preconnect?.({ url: chosenOrigin, numSockets: 4 });
      }
    }

    const restored = restoredWindowState();
    createSplash(restored);
    createMainWindow(restored);

    // After first-launch setup: a submit opens the app window, which setup must not.
    // The menu is rebuilt so it shows whether the shortcut registered.
    quickEntry.start();
    buildMenu();

    // A cold-start link in argv (Windows/Linux). A later open-url link wins.
    const firstArgvDeepLink = process.argv.find((a) => a.startsWith(`${URL_SCHEME}://`));
    if (firstArgvDeepLink && !deepLinks.hasPending()) deepLinks.receive(firstArgvDeepLink);

    takeFiles(sendToFiles(process.argv));

    app.on('activate', openMainWindow);

    // Fallback in case the main window takes longer than 2 s to show: start
    // updater + computer tray after an idle delay without blocking initial load.
    schedulePostShowWork(2_000);
  });

  // With a paired computer the app stays in the tray on every platform; the
  // agent itself is an OS service and keeps running either way.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !computerShell?.keepRunning()) app.quit();
  });

  // macOS: files dropped on the Dock icon, or opened with Kortix from Finder.
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    takeFiles([filePath]);
  });

  app.on('before-quit', flushDirtyStateSync);
  app.on('quit', () => nativeFiles.dispose());
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
