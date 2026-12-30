// Put a file itself on the clipboard, so a paste in Finder, Explorer or an
// email takes the file and not its name.
//
//   macOS    one `public.file-url` item.
//   Windows  Explorer reads CF_HDROP, a format Electron cannot write (a custom
//            name registers another format). Windows PowerShell, part of every
//            Windows, writes it with Set-Clipboard. The path travels in the
//            environment, never in the command, so no name can add to it.
//   Linux    a file list. GNOME and KDE read `text/uri-list`; the older GTK
//            file managers (Xfce, Cinnamon, MATE) read their own format.
//            Electron writes one format at a time, so the desktop decides.

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const GTK_DESKTOPS = /xfce|cinnamon|mate|lxde/i;

/** The clipboard format and content of a file on Linux. Pure. */
function linuxFileClipboard(file, desktop = '') {
  const { href } = pathToFileURL(file);
  return GTK_DESKTOPS.test(desktop)
    ? { format: 'x-special/gnome-copied-files', content: `copy\n${href}` }
    : { format: 'text/uri-list', content: `${href}\r\n` };
}

/** The program that copies a file on Windows. Pure. */
function windowsCopyCommand(file, env) {
  const root = env.SystemRoot || 'C:\\Windows';
  return {
    command: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', 'Set-Clipboard -LiteralPath $env:KORTIX_COPY_FILE -ErrorAction Stop'],
    options: { env: { ...env, KORTIX_COPY_FILE: file }, windowsHide: true, timeout: 15_000 },
  };
}

/** `run`: `child_process.execFile`, as a promise. */
async function copyFileToClipboard(file, { platform, clipboard, env, run }) {
  if (platform === 'darwin') {
    clipboard.writeBuffer('public.file-url', Buffer.from(pathToFileURL(file).href));
  } else if (platform === 'win32') {
    const { command, args, options } = windowsCopyCommand(file, env);
    await run(command, args, options);
  } else {
    const { format, content } = linuxFileClipboard(file, env.XDG_CURRENT_DESKTOP);
    clipboard.writeBuffer(format, Buffer.from(content));
  }
}

module.exports = { copyFileToClipboard, linuxFileClipboard, windowsCopyCommand };
