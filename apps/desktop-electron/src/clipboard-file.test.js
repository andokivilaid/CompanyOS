const { expect, test } = require('bun:test');
const { copyFileToClipboard, linuxFileClipboard, windowsCopyCommand } = require('./clipboard-file');

test('macOS writes a file URL', async () => {
  const written = [];
  await copyFileToClipboard('/tmp/q3 plan.pdf', { platform: 'darwin', env: {}, clipboard: { writeBuffer: (format, buffer) => written.push([format, buffer.toString()]) } });
  expect(written).toEqual([['public.file-url', 'file:///tmp/q3%20plan.pdf']]);
});

test('Windows: the name never reaches the command', async () => {
  const file = "C:\\tmp\\a'; Remove-Item x.pdf";
  const { command, args, options } = windowsCopyCommand(file, { SystemRoot: 'C:\\Windows' });
  expect(command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  expect(args.join(' ')).not.toContain('Remove-Item');
  expect(options.env.KORTIX_COPY_FILE).toBe(file);
  const failed = copyFileToClipboard(file, { platform: 'win32', env: {}, clipboard: {}, run: async () => { throw new Error('no clipboard'); } });
  await expect(failed).rejects.toThrow('no clipboard');
});

test('Linux: a file list, in the format the desktop reads', () => {
  expect(linuxFileClipboard('/tmp/a b.pdf', 'ubuntu:GNOME')).toEqual({ format: 'text/uri-list', content: 'file:///tmp/a%20b.pdf\r\n' });
  expect(linuxFileClipboard('/tmp/a.pdf', 'XFCE')).toEqual({ format: 'x-special/gnome-copied-files', content: 'copy\nfile:///tmp/a.pdf' });
});
