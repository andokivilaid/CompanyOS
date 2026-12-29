const { expect, test } = require('bun:test');
const { installSendTo, sendToFiles, sendToShortcut } = require('./send-to');

const EXE = 'C:\\Programs\\Kortix\\Kortix.exe';
const input = { platform: 'win32', appData: 'C:\\Users\\a\\AppData\\Roaming', appName: 'Kortix', execPath: EXE };

test('the row lives in the SendTo folder and starts this program', () => {
  const shortcut = sendToShortcut(input);
  expect(shortcut.file).toBe('C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\SendTo\\Kortix.lnk');
  expect(shortcut.details).toMatchObject({ target: EXE, args: '--send-to' });
  expect(sendToShortcut({ ...input, platform: 'darwin' })).toBeNull();
});

test('a profile that refuses the shortcut does not stop the launch', () => {
  const refuses = { writeShortcutLink: () => { throw new Error('denied'); } };
  expect(installSendTo(sendToShortcut(input), refuses)).toBe(false);
});

test('takes the files, wherever Chromium put its switches', () => {
  expect(sendToFiles([EXE, '--send-to', 'C:\\a b\\q3.pdf', '\\\\nas\\share\\x.png'])).toEqual(['C:\\a b\\q3.pdf', '\\\\nas\\share\\x.png']);
  expect(sendToFiles([EXE, '--send-to', '--allow-file-access-from-files', 'C:\\q3.pdf'])).toEqual(['C:\\q3.pdf']);
});

test('no file without the flag, and none beside a link', () => {
  expect(sendToFiles([EXE, 'C:\\q3.pdf'])).toEqual([]);
  expect(sendToFiles([EXE, 'kortix://auth', '--send-to', 'C:\\secret.txt'])).toEqual([]);
});
