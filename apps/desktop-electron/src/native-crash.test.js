const { afterEach, beforeEach, expect, test } = require('bun:test');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { takeNativeCrash } = require('./native-crash');

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'desktop-dumps-'));
  mkdirSync(join(dir, 'pending'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const save = (name, dump) => {
  writeFileSync(join(dir, 'pending', `${name}.dmp`), dump);
  writeFileSync(join(dir, 'pending', `${name}.meta`), 'x');
};
const left = () => readdirSync(join(dir, 'pending'));

const X64 = { cpu: 9, pc: 248, fp: 160 };
const ARM64 = { cpu: 12, pc: 264, fp: 240 };
const MAC = 0x8101;
const LINUX = 0x8201;
const WINDOWS = 2;
const ENGINE = 0x7f0000000000n;
const STACK = 0x16f000000n;

/** A dump in the published minidump layout: one crashed thread, the engine, and a stack of `calls`. */
function dumpOf({ cpu, pc, fp }, { system = MAC, pid = 42, code = 6, at = 0x100n, calls = [], start = STACK, loop = false, engine = '/Users/ada/Kortix.app/Electron Framework' } = {}) {
  const dump = Buffer.alloc(8192);
  const [streams, info, misc, threads, modules, exception, registers, name, stack] = [32, 128, 256, 512, 1024, 2048, 2304, 4096, 5120];
  dump.write('MDMP');
  dump.writeUInt32LE(5, 8);
  dump.writeUInt32LE(streams, 12);
  [[7, info], [15, misc], [3, threads], [4, modules], [6, exception]].forEach(([type, where], i) => {
    dump.writeUInt32LE(type, streams + i * 12);
    dump.writeUInt32LE(where, streams + i * 12 + 8);
  });
  dump.writeUInt16LE(cpu, info);
  dump.writeUInt32LE(system, info + 20);
  dump.writeUInt32LE(pid, misc + 8);

  dump.writeUInt32LE(1, modules);
  dump.writeBigUInt64LE(ENGINE, modules + 4);
  dump.writeUInt32LE(0x10000000, modules + 12);
  dump.writeUInt32LE(name, modules + 24);
  dump.writeUInt32LE(dump.write(engine, name + 4, 'utf16le'), name);

  // The second thread crashed.
  dump.writeUInt32LE(2, threads);
  dump.writeUInt32LE(1, threads + 4);
  dump.writeUInt32LE(7, threads + 52);
  dump.writeBigUInt64LE(STACK, threads + 76);
  dump.writeUInt32LE(1024, threads + 84);
  dump.writeUInt32LE(stack, threads + 88);

  dump.writeUInt32LE(7, exception);
  dump.writeUInt32LE(code, exception + 8);
  dump.writeUInt32LE(registers, exception + 164);
  dump.writeBigUInt64LE(ENGINE + at, registers + pc);
  dump.writeBigUInt64LE(start, registers + fp);
  calls.forEach((address, i) => {
    const caller = i + 1 < calls.length ? STACK + BigInt((i + 1) * 32) : loop ? STACK : 0n;
    dump.writeBigUInt64LE(caller, stack + i * 32);
    dump.writeBigUInt64LE(address, stack + i * 32 + 8);
  });
  return dump;
}

test.each([['x64', X64], ['arm64', ARM64]])('a crash on %s names the engine code and its callers, and the dump is gone', (_name, cpu) => {
  save('a', dumpOf(cpu, { at: 0x971f058n, calls: [ENGINE + 0xb38120cn, 0x1234n, ENGINE + 0x7a6b8f7n] }));
  expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+971f058', 'Electron Framework+b38120c', '?', 'Electron Framework+7a6b8f7']);
  expect(left()).toEqual([]);
  expect(takeNativeCrash(dir, 42)).toBeNull();
});

test('the folder of the app, which can hold a user name, is never named', () => {
  for (const engine of ['/Users/ada/Kortix.app/Electron Framework', 'C:\\Users\\ada\\Kortix\\Kortix.exe']) {
    save('a', dumpOf(X64, { engine }));
    expect(takeNativeCrash(dir, 42)[0]).not.toContain('ada');
  }
});

test('the crash of another process is not the crash of this page', () => {
  save('gpu', dumpOf(ARM64, { pid: 43 }));
  expect(takeNativeCrash(dir, 42)).toBeNull();
  expect(left()).toEqual([]);
  save('gpu', dumpOf(ARM64, { pid: 43, at: 0x1n }));
  save('page', dumpOf(ARM64, { at: 0x2n }));
  expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+2', '?']);
});

// Chromium writes one, once, when it meets a state it wants to study. The page keeps running.
test.each([['Linux', LINUX, 0xffffffff], ['macOS', MAC, 0x43507378], ['Windows', WINDOWS, 0x517a7ed]])(
  'a dump of a page that kept running on %s is not its crash', (_name, system, code) => {
    save('study', dumpOf(X64, { system, code, at: 0x1n }));
    expect(takeNativeCrash(dir, 42)).toBeNull();
    expect(left()).toEqual([]);
  },
);

test('Windows code keeps no frame pointer, so only the crash itself is named', () => {
  save('a', dumpOf(X64, { system: WINDOWS, calls: [ENGINE + 1n] }));
  expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+100']);
});

test('a return address that Apple silicon signed still names its code', () => {
  save('a', dumpOf(ARM64, { calls: [(ENGINE + 5n) | (0x5a5an << 48n)] }));
  expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+100', 'Electron Framework+5']);
});

// Windows refuses to delete a dump that something still reads. This runs while the app starts
// and before it offers Reload: it must never throw.
test('a dump that cannot be deleted still gives its address', () => {
  save('a', dumpOf(ARM64));
  mkdirSync(join(dir, 'locked.dmp')); // rmSync refuses a folder
  expect(takeNativeCrash(dir, 42)[0]).toBe('Electron Framework+100');
  expect(() => takeNativeCrash(dir, null)).not.toThrow();
});

test('a damaged stack ends the list', () => {
  for (const start of [STACK - 8n, STACK + 1016n]) {
    save('outside', dumpOf(ARM64, { calls: [ENGINE + 1n], start }));
    expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+100']);
  }
  save('loop', dumpOf(ARM64, { calls: [ENGINE + 1n, ENGINE + 2n], loop: true }));
  expect(takeNativeCrash(dir, 42)).toEqual(['Electron Framework+100', 'Electron Framework+1', 'Electron Framework+2']);
  save('deep', dumpOf(ARM64, { calls: Array(30).fill(ENGINE + 1n) }));
  expect(takeNativeCrash(dir, 42)).toHaveLength(10);
});

test('a damaged or unknown dump reports nothing and is deleted', () => {
  save('empty', Buffer.alloc(0));
  save('cut', dumpOf(ARM64).subarray(0, 600));
  save('intel-32', dumpOf({ ...X64, cpu: 0 }));
  expect(takeNativeCrash(dir, 42)).toBeNull();
  expect(left()).toEqual([]);
});

test('without a page process, or a folder, nothing is read', () => {
  save('last-run', dumpOf(ARM64));
  expect(takeNativeCrash(dir, null)).toBeNull();
  expect(left()).toEqual([]);
  rmSync(dir, { recursive: true });
  expect(takeNativeCrash(dir, 42)).toBeNull();
  expect(existsSync(dir)).toBe(false);
});
