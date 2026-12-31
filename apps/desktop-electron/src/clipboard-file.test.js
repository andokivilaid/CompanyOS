const { expect, test } = require('bun:test');
const { copyFileToClipboard } = require('./clipboard-file');

class ClipboardItem {
  constructor(formats) {
    this.formats = formats;
  }
}

async function copied(file, platform) {
  const written = [];
  await copyFileToClipboard(file, { platform, ClipboardItem, clipboard: { write: async (items) => written.push(...items) } });
  return written.map((item) => item.formats);
}

test('macOS and Windows: the file itself, by its URL', async () => {
  expect(await copied('/tmp/q3 plan.pdf', 'darwin')).toEqual([{ 'text/uri-list': 'file:///tmp/q3%20plan.pdf' }]);
  expect(await copied('/tmp/q3 plan.pdf', 'win32')).toEqual([{ 'text/uri-list': 'file:///tmp/q3%20plan.pdf' }]);
});

test('Linux: one copy carries the list for GNOME and KDE and the one for the older GTK file managers', async () => {
  expect(await copied('/tmp/a b.pdf', 'linux')).toEqual([
    {
      'text/uri-list': 'file:///tmp/a%20b.pdf',
      'electron application/osclipboard;format="x-special/gnome-copied-files"': 'copy\nfile:///tmp/a%20b.pdf',
    },
  ]);
});

test('a name cannot add a second file to the list', async () => {
  const [formats] = await copied('/tmp/a\r\nfile:b.pdf', 'darwin');
  expect(formats['text/uri-list']).toBe('file:///tmp/a%0D%0Afile:b.pdf');
});

test('a refused clipboard fails the command', async () => {
  const clipboard = { write: async () => { throw new Error('no clipboard'); } };
  await expect(copyFileToClipboard('/tmp/a.pdf', { platform: 'darwin', ClipboardItem, clipboard })).rejects.toThrow('no clipboard');
});
