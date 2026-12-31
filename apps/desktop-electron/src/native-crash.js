const fs = require('node:fs');
const path = require('node:path');

// Where a page's process crashed, read from the dump Electron's crash reporter wrote.
//
// A dump holds memory of the process, so it never leaves the computer: this module takes the
// addresses of the engine code out of it and deletes it. "Read a crash report" in the README
// turns the addresses into function names.

const SYSTEM_INFO = 7;
const MISC_INFO = 15;
const THREADS = 3;
const MODULES = 4;
const EXCEPTION = 6;
const WINDOWS = 2;
const MAX_FRAMES = 10;
// Chromium also dumps a page that keeps running, to study a bug: Linux, macOS, Windows.
const STILL_RUNNING = new Set([0xffffffff, 0x43507378, 0x517a7ed]);
// Where each processor's saved registers hold the program counter and the frame pointer.
const REGISTERS = { 9: { pc: 248, fp: 160 }, 12: { pc: 264, fp: 240 } }; // x64, arm64

/**
 * The process a dump is of, and `<module>+<hex offset>` per frame, the crash first. Null for a
 * page that did not crash. Throws on a damaged dump.
 */
function readDump(dump) {
  const u32 = (at) => dump.readUInt32LE(at);
  const u64 = (at) => dump.readBigUInt64LE(at);
  const streams = new Map();
  for (let i = 0; i < u32(8); i += 1) streams.set(u32(u32(12) + i * 12), u32(u32(12) + i * 12 + 8));

  const exception = streams.get(EXCEPTION);
  if (STILL_RUNNING.has(u32(exception + 8))) return null;

  const modules = [];
  const moduleList = streams.get(MODULES);
  for (let i = 0; i < u32(moduleList); i += 1) {
    const at = moduleList + 4 + i * 108;
    const name = u32(at + 20);
    const start = u64(at);
    modules.push({
      start,
      end: start + BigInt(u32(at + 8)),
      // The file name only: the folder can hold a user name.
      name: dump.toString('utf16le', name + 4, name + 4 + u32(name)).split(/[\\/]/).pop(),
    });
  }
  // Mostly compiled JavaScript: it is in no module, and its raw address says nothing.
  const frame = (saved) => {
    // System code on Apple silicon signs a return address in the bits above the address.
    const address = saved & 0x7fffffffffffn;
    const module = modules.find(({ start, end }) => address >= start && address < end);
    return module ? `${module.name}+${(address - module.start).toString(16)}` : '?';
  };

  const registers = u32(exception + 164);
  const { pc, fp } = REGISTERS[dump.readUInt16LE(streams.get(SYSTEM_INFO))];
  const frames = [frame(u64(registers + pc))];

  // Each stack frame starts with the address of its caller's frame, then the return address.
  // Not on Windows: its x64 code keeps no frame pointer.
  if (u32(streams.get(SYSTEM_INFO) + 20) !== WINDOWS) {
    const threadList = streams.get(THREADS);
    let thread = threadList + 4;
    while (u32(thread) !== u32(exception)) thread += 48;
    const stack = u64(thread + 24);
    const stackEnd = stack + BigInt(u32(thread + 32));
    let next = u64(registers + fp);
    let previous = 0n;
    while (next > previous && next >= stack && next + 16n <= stackEnd && frames.length < MAX_FRAMES) {
      const at = u32(thread + 36) + Number(next - stack);
      frames.push(frame(u64(at + 8)));
      previous = next;
      next = u64(at);
    }
  }
  return { pid: u32(streams.get(MISC_INFO) + 8), frames };
}

/**
 * Take the crash of process `pid` out of the crash reporter's folder, and delete every dump
 * there. Null when none is of that process: another crash must not lend it its address.
 *
 * @param {string} dir
 * @param {number | null} pid
 * @returns {string[] | null}
 */
function takeNativeCrash(dir, pid) {
  let found = null;
  let files = [];
  try {
    files = fs.readdirSync(dir, { recursive: true });
  } catch { /* no crash yet: no folder */ }
  for (const file of files) {
    if (!/\.(dmp|meta)$/.test(file)) continue;
    const full = path.join(dir, file);
    try {
      if (pid && file.endsWith('.dmp')) {
        const crash = readDump(fs.readFileSync(full));
        if (crash?.pid === pid) found = crash.frames;
      }
    } catch { /* a damaged dump names nothing */ }
    try {
      fs.rmSync(full, { force: true });
    } catch { /* in use: the next call deletes it, and the app still starts and recovers */ }
  }
  return found;
}

module.exports = { takeNativeCrash };
