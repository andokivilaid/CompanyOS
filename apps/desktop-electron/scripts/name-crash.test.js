const { expect, test } = require('bun:test');
const { Readable } = require('node:stream');
const { nameCrash } = require('./name-crash');

const symbols = () => Readable.from([
  'MODULE mac arm64 ABC Electron Framework\n',
  'FUNC 1000 20 0 v8::Fatal(char const*)\n1000 20 7 1\n',
  'FUNC m 1020 10 0 blink::Paint(int, bool)\nPUBLIC 2000 0 other\n',
]);

test('the crash is named by its address, a caller by its call', async () => {
  // 1020 is the first address of Paint. As a return address it belongs to a call at the end of Fatal.
  expect(
    await nameCrash(symbols(), 'desktop renderer: crashed (exit 5), JS heap 5% full, at Electron Framework+1020 < Electron Framework+1020 < ? < Electron Framework+1030 < Electron Framework+1031'),
  ).toEqual([
    'Electron Framework+1020  blink::Paint(int, bool)',
    'Electron Framework+1020  v8::Fatal(char const*)',
    'Electron Framework+1030  blink::Paint(int, bool)',
    'Electron Framework+1031  ?',
  ]);
});

test('only engine addresses get a name: a system library has its own offsets', async () => {
  expect(await nameCrash(symbols(), 'crashed (exit 5), at CoreFoundation+1004 < libc.so.6+1004 < Kortix Helper (Renderer)+1004 < Kortix.exe+1004')).toEqual([
    'CoreFoundation+1004  ?',
    'libc.so.6+1004  ?',
    'Kortix Helper (Renderer)+1004  ?',
    'Kortix.exe+1004  v8::Fatal(char const*)',
  ]);
});
