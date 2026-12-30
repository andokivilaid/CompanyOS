// Windows Explorer ▸ right-click ▸ Send to ▸ Kortix: the files start a new
// message, unsent. The row is a shortcut in the person's SendTo folder, and
// Explorer starts it with the files as arguments. The app writes the shortcut
// at launch, so an update or a moved install points it at the right program;
// the uninstaller removes it (build/installer.nsh).

const path = require('node:path');

const SEND_TO_FLAG = '--send-to';

/** The shortcut and what it starts. Null off Windows. Pure. */
function sendToShortcut({ platform, appData, appName, execPath }) {
  if (platform !== 'win32') return null;
  return {
    file: path.win32.join(appData, 'Microsoft', 'Windows', 'SendTo', `${appName}.lnk`),
    details: { target: execPath, args: SEND_TO_FLAG, icon: execPath, iconIndex: 0, description: `New message in ${appName}` },
  };
}

/** Never throws: a locked-down profile loses this row, not its launch. */
function installSendTo(shortcut, shell) {
  if (!shortcut) return false;
  try {
    return shell.writeShortcutLink(shortcut.file, 'create', shortcut.details);
  } catch {
    return false;
  }
}

/**
 * The files Explorer passed. Chromium may add switches and move them, so the
 * flag says what this is and every full path is a file. A launch that carries
 * a link takes none: a web page must not name files. Pure.
 */
function sendToFiles(argv) {
  const [, ...args] = argv;
  if (!args.includes(SEND_TO_FLAG) || args.some((arg) => /^[a-z][a-z0-9+.-]+:\/\//i.test(arg))) return [];
  return args.filter((arg) => !arg.startsWith('-') && path.win32.isAbsolute(arg));
}

module.exports = { installSendTo, sendToFiles, sendToShortcut };
