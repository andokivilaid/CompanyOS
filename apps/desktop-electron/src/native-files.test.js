const { afterEach, describe, expect, test } = require('bun:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeFiles, freePath, progressValue, runsWhenOpened, safeName } = require('./native-files');

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function harness(platform = 'darwin', writeText = async () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-native-files-'));
  roots.push(root);
  const downloads = path.join(root, 'Downloads');
  fs.mkdirSync(downloads);
  const calls = [];
  const sent = [];
  const win = {
    isDestroyed: () => false,
    setProgressBar: (...args) => calls.push(['progress', ...args]),
    previewFile: (file) => calls.push(['quickLook', file]),
    webContents: { send: (_channel, event) => sent.push(event) },
  };
  const native = createNativeFiles({
    platform,
    app: { getPath: (name) => (name === 'downloads' ? downloads : root), dock: { downloadFinished: (file) => calls.push(['dock', file]) } },
    shell: {
      openPath: async (file) => (calls.push(['open', file]), ''),
      showItemInFolder: (file) => calls.push(['reveal', file]),
    },
    clipboard: {
      writeText: (text) => (calls.push(['text', text]), writeText()),
    },
    fs,
    fileIcon: async () => 'icon',
    popupShare: (file) => calls.push(['share', file]),
    copyFile: async (file) => void calls.push(['copy', file]),
    getWindow: () => win,
  });
  return { native, calls, sent, downloads };
}

/** An Electron DownloadItem that has not started. */
function item(name, total = 10) {
  const download = new EventEmitter();
  let savePath = '';
  let received = 0;
  return Object.assign(download, {
    getFilename: () => name,
    getTotalBytes: () => total,
    getReceivedBytes: () => received,
    setSavePath: (value) => (savePath = value),
    getSavePath: () => savePath,
    setSaveDialogOptions: (options) => (download.dialog = options),
    receive: (bytes) => ((received = bytes), download.emit('updated')),
    finish: (state = 'completed', at = savePath) => {
      savePath = at;
      if (state === 'completed') fs.writeFileSync(savePath, 'x');
      download.emit('done', {}, state);
    },
  });
}

describe('names', () => {
  test('a name never leaves its folder', () => {
    expect(safeName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeName('a:b?.pdf')).toBe('a_b_.pdf');
    expect(safeName('')).toBe('file');
  });

  test('a second download gets a number before its extension', () => {
    const taken = new Set([path.join('/d', 'q3.pdf'), path.join('/d', 'q3 (1).pdf')]);
    expect(freePath('/d', 'q3.pdf', (file) => taken.has(file))).toBe(path.join('/d', 'q3 (2).pdf'));
  });

  test('programs and scripts run when opened, documents do not', () => {
    for (const name of ['a.exe', 'a.COMMAND', 'a.sh', 'a.webloc', 'a.py', 'a.docm', 'a.xls', 'a.jnlp', 'a.application', 'a.library-ms', 'a.html', 'a.pdf.exe', 'a.newtype', 'Makefile']) expect(runsWhenOpened(name)).toBe(true);
    for (const name of ['q3.pdf', 'plan.md', 'data.xlsx', 'photo.PNG']) expect(runsWhenOpened(name)).toBe(false);
  });
});

test('the icon bar adds up the running downloads', () => {
  expect(progressValue([])).toBe(-1);
  expect(progressValue([{ received: 5, total: 10 }, { received: 5, total: 30 }])).toBe(0.25);
  expect(progressValue([{ received: 5, total: 0 }])).toBeGreaterThan(1);
});

describe('downloads', () => {
  test('saves to Downloads, reports progress, then the page can open and show it', async () => {
    const { native, calls, sent, downloads } = harness();
    native.invoke('file_expect_download', { key: 'reports/q3.pdf' });
    const download = item('q3.pdf');
    native.onWillDownload({}, download);
    download.receive(5);
    expect(calls).toContainEqual(['progress', 0.5]);
    download.finish();
    expect(calls).toContainEqual(['progress', -1]);
    const saved = path.join(downloads, 'q3.pdf');
    expect(sent).toEqual([{ id: expect.any(String), key: 'reports/q3.pdf', name: 'q3.pdf', state: 'completed', canOpen: true }]);
    await native.invoke('file_open', { id: sent[0].id });
    native.invoke('file_reveal', { id: sent[0].id });
    await native.invoke('file_copy_path', { id: sent[0].id });
    expect(calls).toContainEqual(['open', saved]);
    expect(calls).toContainEqual(['reveal', saved]);
    expect(calls).toContainEqual(['text', saved]);
  });

  test('Download as… leaves the path to the save window', () => {
    const { native, downloads } = harness();
    native.invoke('file_expect_download', { key: 'q3.pdf', saveAs: true });
    const download = item('q3.pdf');
    native.onWillDownload({}, download);
    expect(download.getSavePath()).toBe('');
    expect(download.dialog.defaultPath).toBe(path.join(downloads, 'q3.pdf'));
    // One download only: the next one saves by itself.
    const next = item('b.pdf');
    native.onWillDownload({}, next);
    expect(next.getSavePath()).toBe(path.join(downloads, 'b.pdf'));
  });

  test('a cancelled save window is not a failure; an interrupted one is, in red on Windows', () => {
    const { native, calls, sent } = harness('win32');
    const cancelled = item('a.pdf');
    native.onWillDownload({}, cancelled);
    cancelled.finish('cancelled');
    expect(calls.some(([, , options]) => options?.mode === 'error')).toBe(false);
    const broken = item('b.pdf');
    native.onWillDownload({}, broken);
    broken.finish('interrupted');
    expect(sent.map((event) => event.state)).toEqual(['cancelled', 'failed']);
    expect(calls).toContainEqual(['progress', 1, { mode: 'error' }]);
  });
});

describe('copies for the system', () => {
  test('Copy path says when the clipboard refused it', async () => {
    const { native } = harness('linux', async () => {
      throw new Error('no clipboard');
    });
    const { id } = await native.invoke('file_stage', { name: 'q3.pdf', bytes: new Uint8Array([1]) });
    await expect(native.invoke('file_copy_path', { id })).rejects.toThrow('no clipboard');
  });

  test('a staged file can be copied, previewed, shared and dragged out, then is removed', async () => {
    const { native, calls } = harness();
    const { id, name } = await native.invoke('file_stage', { name: 'q3.pdf', bytes: new Uint8Array([1, 2]) });
    expect(name).toBe('q3.pdf');
    native.invoke('file_copy', { id });
    native.invoke('file_quick_look', { id });
    native.invoke('file_share', { id });
    let dragged;
    await native.invoke('file_drag', { id }, { startDrag: (value) => (dragged = value) });
    expect(calls.find(([kind]) => kind === 'copy')[1]).toMatch(/q3\.pdf$/);
    expect(fs.readFileSync(dragged.file)).toEqual(Buffer.from([1, 2]));
    native.dispose();
    expect(fs.existsSync(dragged.file)).toBe(false);
  });

  test('staged copies stand in a new private folder with a name nobody can guess', async () => {
    const dirs = [];
    for (let run = 0; run < 2; run += 1) {
      const { native } = harness();
      const { id } = await native.invoke('file_stage', { name: 'q3.pdf', bytes: new Uint8Array([1]) });
      let dragged;
      await native.invoke('file_drag', { id }, { startDrag: (value) => (dragged = value) });
      const root = path.dirname(path.dirname(dragged.file));
      expect(path.basename(root)).not.toContain(String(process.pid));
      if (process.platform !== 'win32') expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      dirs.push(path.basename(root));
      native.dispose();
    }
    expect(dirs[0]).not.toBe(dirs[1]);
  });

  test('a script is shown in its folder, never run', async () => {
    const { native, calls } = harness();
    const { id, canOpen } = await native.invoke('file_stage', { name: 'setup.command', bytes: new Uint8Array([1]) });
    expect(canOpen).toBe(false);
    expect(await native.invoke('file_open', { id })).toEqual({ opened: false });
    expect(calls.map(([kind]) => kind)).toEqual(['reveal']);
  });

  test('the page cannot name a path', () => {
    const { native } = harness();
    expect(() => native.invoke('file_reveal', { id: '/etc/passwd' })).toThrow('not on this computer');
    expect(native.handles('file_reveal')).toBe(true);
    expect(native.handles('constructor')).toBe(false);
  });
});
