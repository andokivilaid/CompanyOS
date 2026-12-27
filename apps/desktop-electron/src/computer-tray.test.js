const { afterEach, beforeEach, describe, expect, it, mock, spyOn } = require('bun:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appEmitter = new EventEmitter();
const powerMonitorEmitter = new EventEmitter();

let currentUserData = '';

class FakeTray extends EventEmitter {
  setToolTip() {}
  setContextMenu() {}
  destroy() {}
}

mock.module('electron', () => ({
  app: Object.assign(appEmitter, {
    isPackaged: false,
    isInApplicationsFolder: () => true,
    getPath: (name) => (name === 'userData' ? currentUserData : os.tmpdir()),
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: () => {},
    quit: () => {},
    focus: () => {},
  }),
  BrowserWindow: Object.assign(function FakeBrowserWindow() {}, {
    getFocusedWindow: () => null,
  }),
  Menu: { buildFromTemplate: () => ({}) },
  Notification: Object.assign(function FakeNotification() {}, { isSupported: () => false }),
  Tray: FakeTray,
  desktopCapturer: { getSources: async () => [] },
  dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox: () => {} },
  nativeImage: {
    createFromPath: () => ({ setTemplateImage: () => {} }),
  },
  net: {
    fetch: async () => ({
      ok: true,
      text: async () => 'window.__KORTIX_RUNTIME_CONFIG={"BACKEND_URL":"https://api.kortix.com/v1"};',
    }),
  },
  powerMonitor: powerMonitorEmitter,
  shell: { openExternal: async () => {}, openPath: async () => '' },
  systemPreferences: {
    isTrustedAccessibilityClient: () => true,
    getMediaAccessStatus: () => 'granted',
  },
}));

const computer = require('./computer');
delete require.cache[require.resolve('./computer-tray')];
const { setupComputer } = require('./computer-tray');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) p = p.then(() => {});
  return p;
}

const tempDirs = [];
const spies = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kortix-computer-tray-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  const timeouts = new Map();

  globalThis.setInterval = (fn, ms) => {
    const id = nextId++;
    intervals.set(id, { id, fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    timeouts.set(id, { id, fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timeouts.delete(id);
  };

  return {
    intervals,
    timeouts,
    intervalsByMs: (ms) => [...intervals.values()].filter((t) => t.ms === ms),
    timeoutsByMs: (ms) => [...timeouts.values()].filter((t) => t.ms === ms),
    restore() {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

let fakeTimers = null;

beforeEach(() => {
  appEmitter.removeAllListeners();
  powerMonitorEmitter.removeAllListeners();
  currentUserData = makeTempDir();
});

afterEach(() => {
  appEmitter.emit('will-quit');
  for (const s of spies.splice(0)) s.mockRestore();
  if (fakeTimers) {
    fakeTimers.restore();
    fakeTimers = null;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createPairedTray() {
  const cliFile = path.join(currentUserData, 'fake-agent-cli.js');
  fs.writeFileSync(cliFile, '// stub', 'utf8');

  spies.push(spyOn(computer, 'ensureDevAgentCli').mockReturnValue(cliFile));
  spies.push(
    spyOn(computer, 'computerStatus').mockResolvedValue({
      paired: true,
      state: 'online',
      serviceActive: true,
      paused: false,
      needsRepair: false,
      access: { mode: 'always', keepAwake: false, keepAwakeSupported: false },
      capabilities: [],
    }),
  );

  const shell = setupComputer({
    channel: 'stable',
    appUrl: () => 'https://kortix.com',
    isConfiguredAppUrl: () => true,
    shouldLoadInApp: () => true,
    getMainWindow: () => null,
    openMainWindow: () => {},
    backgroundColor: () => '#090909',
  });
  return shell;
}

describe('computer-tray power management', () => {
  it('keeps heartbeatTimer active on lock-screen and pauses it only on suspend', async () => {
    fakeTimers = createFakeTimers();
    const utimesSpy = spyOn(fs.promises, 'utimes').mockResolvedValue(undefined);
    spies.push(utimesSpy);
    const watchSpy = spyOn(fs, 'watch').mockReturnValue({ close: () => {} });
    spies.push(watchSpy);

    const shell = createPairedTray();
    shell.start();
    await flushMicrotasks(12);

    // Steady online state: 5s poll, 15s heartbeat, 5m full refresh all scheduled.
    expect(fakeTimers.intervalsByMs(5_000)).toHaveLength(1);
    expect(fakeTimers.intervalsByMs(15_000)).toHaveLength(1);
    expect(fakeTimers.timeoutsByMs(5 * 60_000)).toHaveLength(1);

    // lock-screen: pauses poll + fullRefresh, keeps heartbeatTimer active.
    utimesSpy.mockClear();
    powerMonitorEmitter.emit('lock-screen');
    expect(fakeTimers.intervalsByMs(5_000)).toHaveLength(0);
    expect(fakeTimers.timeoutsByMs(5 * 60_000)).toHaveLength(0);
    expect(fakeTimers.intervalsByMs(15_000)).toHaveLength(1);

    // Heartbeat tick while screen-locked still touches desktop-app.json.
    fakeTimers.intervalsByMs(15_000)[0].fn();
    await flushMicrotasks();
    expect(utimesSpy).toHaveBeenCalledTimes(1);
    expect(String(utimesSpy.mock.calls[0][0])).toMatch(/desktop-app\.json$/);

    // suspend: pauses heartbeatTimer as well.
    utimesSpy.mockClear();
    powerMonitorEmitter.emit('suspend');
    expect(fakeTimers.intervalsByMs(15_000)).toHaveLength(0);
    expect(fakeTimers.intervalsByMs(5_000)).toHaveLength(0);

    // resume (while screen is still locked): resumes heartbeat immediately, keeps poll paused.
    powerMonitorEmitter.emit('resume');
    await flushMicrotasks();
    expect(fakeTimers.intervalsByMs(15_000)).toHaveLength(1);
    expect(fakeTimers.intervalsByMs(5_000)).toHaveLength(0);
    expect(utimesSpy).toHaveBeenCalledTimes(1);

    // unlock-screen: resumes polling and full refresh.
    powerMonitorEmitter.emit('unlock-screen');
    await flushMicrotasks(12);
    expect(fakeTimers.intervalsByMs(5_000)).toHaveLength(1);
    expect(fakeTimers.intervalsByMs(15_000)).toHaveLength(1);
    expect(fakeTimers.timeoutsByMs(5 * 60_000)).toHaveLength(1);
  });
});

describe('computer-tray home watcher', () => {
  // Windows raises EPERM on the watcher when the watched directory is removed.
  it('survives a watcher error; the poll still sees the next change', async () => {
    fakeTimers = createFakeTimers();
    const watchers = [];
    let mtimeMs = 1;
    spies.push(spyOn(fs.promises, 'stat').mockImplementation(async () => ({ mtimeMs })));
    spies.push(
      spyOn(fs, 'watch').mockImplementation(() => {
        const watcher = Object.assign(new EventEmitter(), { close: mock() });
        watchers.push(watcher);
        return watcher;
      }),
    );

    const shell = createPairedTray();
    shell.start();
    await flushMicrotasks(12);
    expect(watchers).toHaveLength(1);

    watchers[0].emit('error', Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' }));
    expect(watchers[0].close).toHaveBeenCalledTimes(1);

    mtimeMs = 2;
    computer.computerStatus.mockClear();
    fakeTimers.intervalsByMs(5_000)[0].fn();
    await flushMicrotasks(12);
    expect(computer.computerStatus).toHaveBeenCalledTimes(1);
  });
});

describe('computer-tray checkFiles re-entrancy', () => {
  it('re-runs checkFiles when fs.watch fires while a stat pass is already in flight', async () => {
    fakeTimers = createFakeTimers();
    let watchCallback = null;
    spies.push(
      spyOn(fs, 'watch').mockImplementation((_dir, _opts, cb) => {
        watchCallback = cb;
        return { close: () => {} };
      }),
    );

    let currentMtime = 100;
    let blockNextPass = false;
    let firstPassGate = null;
    let statPasses = 0;

    spies.push(
      spyOn(fs.promises, 'stat').mockImplementation(async (filePath) => {
        if (String(filePath).endsWith('access-request.json')) {
          statPasses += 1;
          const mtimeForThisPass = currentMtime;
          if (blockNextPass) {
            blockNextPass = false;
            firstPassGate = deferred();
            await firstPassGate.promise;
          }
          return { mtimeMs: mtimeForThisPass };
        }
        return { mtimeMs: 1 };
      }),
    );

    const shell = createPairedTray();
    const statusSpy = computer.computerStatus;
    shell.start();
    await flushMicrotasks(12);
    expect(typeof watchCallback).toBe('function');

    // Clear counters after initial startup pass.
    statPasses = 0;
    statusSpy.mockClear();

    // Event #1 starts checkFiles() and pauses mid-stat with mtime=200.
    currentMtime = 200;
    blockNextPass = true;
    watchCallback('change', 'access-request.json');
    expect(statPasses).toBe(1);
    expect(firstPassGate).not.toBeNull();

    // Event #2 arrives re-entrantly while pass #1 is still in flight, with newer mtime=300.
    currentMtime = 300;
    watchCallback('change', 'access-request.json');
    // Pass #2 must not overlap pass #1.
    expect(statPasses).toBe(1);

    // Completing pass #1 must immediately trigger pass #2 so mtime=300 is not dropped.
    firstPassGate.resolve();
    await flushMicrotasks(16);

    expect(statPasses).toBe(2);
    // Both changes (200 and 300) were observed without waiting for the 5s poll.
    expect(statusSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('does not re-run a queued recheck after suspend', async () => {
    fakeTimers = createFakeTimers();
    let watchCallback = null;
    spies.push(
      spyOn(fs, 'watch').mockImplementation((_dir, _opts, cb) => {
        watchCallback = cb;
        return { close: () => {} };
      }),
    );

    let blockNextPass = false;
    let gate = null;
    let statPasses = 0;

    spies.push(
      spyOn(fs.promises, 'stat').mockImplementation(async (filePath) => {
        if (String(filePath).endsWith('state.json')) {
          statPasses += 1;
          if (blockNextPass) {
            blockNextPass = false;
            gate = deferred();
            await gate.promise;
          }
          return { mtimeMs: statPasses * 100 };
        }
        return { mtimeMs: 1 };
      }),
    );

    const shell = createPairedTray();
    shell.start();
    await flushMicrotasks(12);

    statPasses = 0;
    blockNextPass = true;
    watchCallback('change', 'state.json');
    expect(statPasses).toBe(1);

    // Queue a recheck, then suspend before pass #1 finishes.
    watchCallback('change', 'state.json');
    powerMonitorEmitter.emit('suspend');

    gate.resolve();
    await flushMicrotasks(12);
    expect(statPasses).toBe(1);
  });
});
