const { describe, it, expect } = require('bun:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

function optionalRequire(path) {
  try {
    return require(path);
  } catch {
    return {};
  }
}

const windowState = optionalRequire('./window-state');
const popupRules = optionalRequire('./popup-rules');
const lifecycleRules = optionalRequire('./lifecycle-rules');
const menuState = optionalRequire('./menu-state');
const themeState = optionalRequire('./theme-state');
const basicAuth = require('./basic-auth');
const mainSource = readFileSync(join(__dirname, 'main.js'), 'utf8');
const preloadSource = readFileSync(join(__dirname, 'preload.js'), 'utf8');

describe('window state restoration', () => {
  const primary = { x: 0, y: 25, width: 1440, height: 875 };
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };

  it('restores valid bounds and the maximized state', () => {
    expect(
      windowState.restoreWindowState?.(
        {
          bounds: { x: 1600, y: 80, width: 1000, height: 700 },
          maximized: true,
        },
        [primary, secondary],
        primary,
      ),
    ).toEqual({
      bounds: { x: 1600, y: 80, width: 1000, height: 700 },
      maximized: true,
    });
  });

  it('centers an off-screen window on the primary display and enforces the minimum size', () => {
    expect(
      windowState.restoreWindowState?.(
        {
          bounds: { x: 4000, y: 4000, width: 500, height: 300 },
          maximized: false,
        },
        [primary],
        primary,
      ),
    ).toEqual({
      bounds: { x: 360, y: 222, width: 720, height: 480 },
      maximized: false,
    });
  });

  it('makes partially visible and oversized saved bounds fully visible', () => {
    expect(
      windowState.restoreWindowState?.(
        {
          bounds: { x: 1439, y: 870, width: 1000, height: 700 },
          maximized: false,
        },
        [primary],
        primary,
      ),
    ).toEqual({
      bounds: { x: 440, y: 200, width: 1000, height: 700 },
      maximized: false,
    });
    expect(
      windowState.restoreWindowState?.(
        {
          bounds: { x: 0, y: 25, width: 3000, height: 2000 },
          maximized: false,
        },
        [primary],
        primary,
      ),
    ).toEqual({
      bounds: { x: 0, y: 25, width: 1440, height: 875 },
      maximized: false,
    });
  });

  it('normalizes persisted zoomFactor with 0.94 default and [0.5, 3] clamp', () => {
    expect(windowState.normalizeZoomFactor?.(undefined)).toBe(0.94);
    expect(windowState.normalizeZoomFactor?.(0)).toBe(0.94);
    expect(windowState.normalizeZoomFactor?.(Number.NaN)).toBe(0.94);
    expect(windowState.normalizeZoomFactor?.(0.2)).toBe(0.5);
    expect(windowState.normalizeZoomFactor?.(5)).toBe(3);
    expect(windowState.normalizeZoomFactor?.(1.1)).toBe(1.1);
  });
});

describe('popup navigation policy', () => {
  it('allows an opener-preserving about:blank OAuth popup', () => {
    expect(
      popupRules.decidePopup?.({
        url: 'about:blank',
        disposition: 'new-window',
        features: 'width=520,height=720',
      }),
    ).toBe('popup');
    expect(
      popupRules.decidePopup?.({
        url: '',
        disposition: 'new-window',
        features: 'width=520',
      }),
    ).toBe('popup');
  });

  it('keeps ordinary links external and rejects unsafe popup schemes', () => {
    expect(
      popupRules.decidePopup?.({
        url: 'https://docs.example.test',
        disposition: 'foreground-tab',
        features: 'noopener',
      }),
    ).toBe('external');
    expect(
      popupRules.isAllowedPopupNavigation?.(
        'https://auth.example.test/authorize',
      ),
    ).toBe(true);
    expect(popupRules.isAllowedPopupNavigation?.('file:///tmp/token')).toBe(
      false,
    );
  });
});

describe('desktop lifecycle decisions', () => {
  it('recreates the main window when only a popup remains', () => {
    expect(lifecycleRules.needsMainWindow?.(null)).toBe(true);
    expect(lifecycleRules.needsMainWindow?.({ isDestroyed: () => true })).toBe(
      true,
    );
    expect(lifecycleRules.needsMainWindow?.({ isDestroyed: () => false })).toBe(
      false,
    );
  });

  it('allows unload only when the user chooses Leave', () => {
    expect(lifecycleRules.shouldAllowPreventedUnload?.(0)).toBe(true);
    expect(lifecycleRules.shouldAllowPreventedUnload?.(1)).toBe(false);
  });

  it('restores a minimized main window before showing and focusing it', () => {
    const calls = [];
    lifecycleRules.revealMainWindow?.({
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: () => calls.push('restore'),
      show: () => calls.push('show'),
      focus: () => calls.push('focus'),
    });
    expect(calls).toEqual(['restore', 'show', 'focus']);
  });
});

describe('native menu state', () => {
  it('with desktop tabs on, enables Close Tab on every project page', () => {
    for (const path of ['', '/admin/models', '/goals']) {
      expect(
        menuState.menuContextForUrl?.(`https://kortix.com/workspaces/project-1${path}`, true),
      ).toEqual({ inProject: true, hasActiveTab: true });
    }
    expect(menuState.menuContextForUrl?.('https://kortix.com/new', true)).toEqual({
      inProject: false,
      hasActiveTab: false,
    });
  });

  it('with desktop tabs off, enables Close Tab only on a session or Customize, as before tabs', () => {
    expect(
      menuState.menuContextForUrl?.('https://kortix.com/workspaces/project-1'),
    ).toEqual({
      inProject: true,
      hasActiveTab: false,
    });
    expect(
      menuState.menuContextForUrl?.('https://kortix.com/workspaces/project-1/customize/agents'),
    ).toEqual({
      inProject: true,
      hasActiveTab: true,
    });
    expect(
      menuState.menuContextForUrl?.(
        'https://kortix.com/workspaces/project-1/sessions/session-1',
      ),
    ).toEqual({
      inProject: true,
      hasActiveTab: true,
    });
    expect(menuState.menuContextForUrl?.('https://kortix.com/new')).toEqual({
      inProject: false,
      hasActiveTab: false,
    });
    expect(
      menuState.menuContextForUrl?.('https://kortix.com/workspaces/start'),
    ).toEqual({
      inProject: false,
      hasActiveTab: false,
    });
  });
});

describe('native theme persistence', () => {
  it('keeps light, dark, and system as the only stored choices', () => {
    expect(themeState.normalizeTheme?.('light')).toBe('light');
    expect(themeState.normalizeTheme?.('dark')).toBe('dark');
    expect(themeState.normalizeTheme?.('system')).toBe('system');
    expect(themeState.normalizeTheme?.('sepia')).toBe('light');
  });

  it('chooses a launch background without drawing a theme flash', () => {
    // No stored palettes = the defaults, Pure light / Kortix dark.
    expect(themeState.backgroundForTheme?.('light', true)).toBe('#FFFFFF');
    expect(themeState.backgroundForTheme?.('dark', false)).toBe('#090909');
    expect(themeState.backgroundForTheme?.('system', false)).toBe('#FFFFFF');
    expect(themeState.backgroundForTheme?.('system', true)).toBe('#090909');
  });

  it('matches the canvas of the stored light or dark palette', () => {
    const choice = { light: 'light', dark: 'pure-dark' };
    // An explicit Kortix light choice keeps its own canvas.
    expect(themeState.backgroundForTheme?.('light', true, choice)).toBe('#F0F0F0');
    expect(themeState.backgroundForTheme?.('dark', false, choice)).toBe('#0A0A0A');
    // Generated Kortix themes resolve from kortix-theme-backgrounds.json.
    expect(themeState.backgroundForTheme?.('light', false, { light: 'catppuccin-latte' })).toBe(
      '#EFF1F5',
    );
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'tokyo-night-storm' })).toBe(
      '#24283B',
    );
    // The legacy `jellybean` id aliases to its terminal-theme replacement.
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'jellybean' })).toBe('#121212');
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'jellybeans-default' })).toBe(
      '#121212',
    );
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'iceberg-dark' })).toBe('#161821');
    expect(themeState.backgroundForTheme?.('light', false, { light: 'iceberg-light' })).toBe('#E8E9EC');
    // A removed palette falls back to the default canvas.
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'midnight' })).toBe('#090909');
    // A light id stored as the dark choice is never a dark palette.
    expect(themeState.backgroundForTheme?.('dark', false, { dark: 'catppuccin-latte' })).toBe(
      '#090909',
    );
  });

  it('keeps only known palettes as stored choices', () => {
    expect(themeState.normalizeChoice?.({ light: 'light', dark: 'neon' })).toEqual({
      light: 'light',
      dark: 'dark',
    });
    expect(themeState.normalizeChoice?.(undefined)).toEqual({
      light: 'pure-light',
      dark: 'dark',
    });
    // Prototype keys are not palettes.
    expect(themeState.normalizeChoice?.({ light: 'toString' }).light).toBe('pure-light');
    // The legacy `jellybean` id aliases to its terminal-theme replacement.
    expect(themeState.normalizeChoice?.({ dark: 'jellybean' })).toEqual({
      light: 'pure-light',
      dark: 'jellybeans-default',
    });
    // A generated terminal-theme id is a known palette.
    expect(themeState.normalizeChoice?.({ light: 'catppuccin-latte', dark: 'tokyo-night-storm' })).toEqual({
      light: 'catppuccin-latte',
      dark: 'tokyo-night-storm',
    });
  });
});

describe('Basic authentication challenge identity', () => {
  it('stores proxy credentials independently per proxy host and port', () => {
    expect(
      basicAuth.challengeKey?.({
        isProxy: true,
        host: 'proxy.example.test',
        port: 8080,
      }),
    ).toBe('proxy:proxy.example.test:8080');
    expect(
      basicAuth.challengeKey?.({
        isProxy: false,
        host: 'dev.kortix.com',
        port: 443,
      }),
    ).toBe('origin:dev.kortix.com:443');
  });
});

describe('Electron integration wiring', () => {
  it('uses native macOS traffic lights and never draws replacements', () => {
    expect(mainSource).toContain("titleBarStyle: 'hidden'");
    expect(mainSource).toContain(
      'trafficLightPosition: macTrafficLightPosition()',
    );
    expect(mainSource).toContain(
      'configureNativeWindowControls(mainWindow, isMac)',
    );
  });

  it('bridges native full-screen and menu commands into the renderer', () => {
    expect(mainSource).toContain("send('kortix:fullscreen'");
    expect(mainSource).toContain('syncRendererWindowState();');
    expect(mainSource).toContain("send('kortix:command'");
    expect(preloadSource).toContain(
      "setAttribute('data-desktop-fullscreen', 'true')",
    );
    expect(preloadSource).toContain("CustomEvent('kortix-desktop-command'");
  });

  it('hands a Quick Entry prompt only to the trusted app page, as a pull', () => {
    // The poke carries no text; the page pulls it through the sender-gated funnel.
    expect(preloadSource).toContain("CustomEvent('kortix-desktop-quick-entry')");
    const funnel = mainSource.slice(mainSource.indexOf("ipcMain.handle('kortix:invoke'"));
    expect(funnel.indexOf('if (!isTrustedSender(event))')).toBeLessThan(funnel.indexOf("case 'quick_entry_take':"));
    // Starts after first-launch setup, and gives the OS shortcut back on quit.
    expect(mainSource.indexOf('quickEntry.start()')).toBeGreaterThan(mainSource.indexOf("openInstanceChooser({ mode: 'setup'"));
    expect(mainSource).toContain("app.on('will-quit', () => globalShortcut.unregisterAll())");
    // A hidden bar must not keep Windows/Linux running after the app window closes.
    expect(mainSource).toContain('quickEntry?.close();');
  });

  it('isolates the Quick Entry bar like every other shell window', () => {
    const quickEntry = readFileSync(join(__dirname, 'quick-entry.js'), 'utf8');
    expect(quickEntry).toContain('contextIsolation: true');
    expect(quickEntry).toContain('nodeIntegration: false');
    expect(quickEntry).toContain('sandbox: true');
    expect(quickEntry).toContain('event.sender === win.webContents');
  });

  it('asks before a prevented unload and accepts proxy Basic challenges', () => {
    expect(mainSource).toContain("webContents.on('will-prevent-unload'");
    expect(mainSource).toContain(
      'if (!authInfo.isProxy && !isAppOriginChallenge(authInfo))',
    );
  });

  it('acquires the single-instance lock before loading Sentry or updater', () => {
    const lockIdx = mainSource.indexOf('app.requestSingleInstanceLock()');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(lockIdx).toBeLessThan(mainSource.indexOf("require('./crash-telemetry')"));
    expect(lockIdx).toBeLessThan(mainSource.indexOf("require('./updater')"));
  });

  it('wires updater window getters synchronously before menu creation and serializes state files', () => {
    const configureIdx = mainSource.indexOf('configureAutoUpdater(');
    expect(configureIdx).toBeGreaterThan(-1);
    expect(configureIdx).toBeLessThan(mainSource.indexOf('function buildMenu()'));
    expect(mainSource).toContain('createSerializedFileWriter(statePath)');
    expect(mainSource).toContain('createSerializedFileWriter(themePath)');
  });
});

function parseFlatPlist(xml) {
  const entries = new Map();
  const entry = /<key>([^<]+)<\/key>\s*(?:<(true|false)\s*\/>|<string>([^<]*)<\/string>)/g;
  for (const [, key, bool, text] of xml.matchAll(entry)) {
    entries.set(key, bool ? bool === 'true' : text);
  }
  return entries;
}

describe('macOS hardened-runtime entitlements', () => {
  const entitlements = parseFlatPlist(
    readFileSync(join(__dirname, '..', 'build', 'entitlements.mac.plist'), 'utf8'),
  );
  const builderConfig = readFileSync(join(__dirname, '..', 'electron-builder.yml'), 'utf8');

  it('keeps macOS library validation and DYLD environment filtering enforced', () => {
    expect(entitlements.has('com.apple.security.cs.disable-library-validation')).toBe(false);
    expect(entitlements.has('com.apple.security.cs.allow-dyld-environment-variables')).toBe(false);
  });

  it('keeps the JIT and feature entitlements a signed build needs', () => {
    expect(entitlements.get('com.apple.security.cs.allow-jit')).toBe(true);
    expect(entitlements.get('com.apple.security.cs.allow-unsigned-executable-memory')).toBe(true);
    expect(entitlements.get('com.apple.security.automation.apple-events')).toBe(true);
    expect(entitlements.get('com.apple.security.device.audio-input')).toBe(true);
    expect(entitlements.get('com.apple.security.network.client')).toBe(true);
  });

  it('signs every macOS binary with the hardened runtime and this entitlements file', () => {
    expect(builderConfig).toMatch(/^\s*hardenedRuntime:\s*true\s*$/m);
    expect(builderConfig).toMatch(/^\s*entitlements:\s*build\/entitlements\.mac\.plist\s*$/m);
    expect(builderConfig).toMatch(
      /^\s*entitlementsInherit:\s*build\/entitlements\.mac\.plist\s*$/m,
    );
  });
});
