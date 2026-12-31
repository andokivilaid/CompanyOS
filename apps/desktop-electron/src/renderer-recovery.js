// Renderer recovery policy for the desktop shell — pure, no Electron.
//
// When the main window's renderer process dies, the window keeps its
// background colour and nothing else: no page, no script, no in-app exit.
// main.js asks this module whether to offer Reload.

/**
 * Whether a `render-process-gone` event left the window without a page.
 * Everything except a clean exit does: crashed, killed, oom, abnormal-exit,
 * launch-failed, integrity-failure. Missing details recover too — an empty
 * window is the worse mistake.
 *
 * @param {{ reason?: string } | undefined} details
 */
function rendererGoneNeedsRecovery(details) {
  return details?.reason !== 'clean-exit';
}

/**
 * What the crash report says. Electron gives a page that ran out of JavaScript
 * memory `crashed (exit 5)`, the same pair as a fatal engine check. The engine code
 * that stopped (native-crash.js) tells them apart. The page's last heap reading (0 to 1,
 * sent by preload.js) is a hint: a page can fill its memory between two readings.
 *
 * @param {{ reason?: string, exitCode?: number } | undefined} details
 * @param {unknown} heapUse
 * @param {string[] | null} [frames]
 */
function rendererGoneDetail(details, heapUse, frames) {
  const exit = `${details?.reason || 'unknown'} (exit ${details?.exitCode ?? 'unknown'})`;
  const heap = Number.isFinite(heapUse) ? `, JS heap ${Math.round(heapUse * 100)}% full` : '';
  return `${exit}${heap}${frames ? `, at ${frames.join(' < ')}` : ''}`;
}

/**
 * Keep a window's last heap reading, until its page changes or a report takes it:
 * a page that dies before its first reading must not get the number of another.
 *
 * @param {import('electron').WebContents} webContents
 * @returns {() => unknown} takes the reading
 */
function watchHeapUse(webContents) {
  let heapUse = null;
  const take = () => {
    const last = heapUse;
    heapUse = null;
    return last;
  };
  webContents.ipc.on('kortix:heap-use', (_event, use) => {
    heapUse = use;
  });
  webContents.on('did-navigate', take);
  return take;
}

module.exports = { rendererGoneDetail, rendererGoneNeedsRecovery, watchHeapUse };
