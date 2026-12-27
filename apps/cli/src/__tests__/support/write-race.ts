/**
 * Loaded into the CLI process before the CLI (`bun --preload`, `RunOptions.preload`
 * in apps-source-harness.ts). When the first write(2) of the CLI fails, a
 * member of the workspace replaces the half-written file `WRITE_RACE_NAME` in
 * the folder the CLI is in, before the CLI's own cleanup runs: the file is
 * renamed to `<name>.half` and, with `WRITE_RACE_PUT=file`, another file takes
 * its name. The CLI's code is unchanged: this wraps `fs.writeSync` in the process.
 */
// A module (the export below), so its names stay out of the global scope. `require` because the property of the namespace import is read-only.
export {};
const fs = require('node:fs');

const { WRITE_RACE_NAME: name, WRITE_RACE_PUT: put } = process.env;
const write = fs.writeSync;
let raced = false;

fs.writeSync = (...args: unknown[]) => {
  try {
    return write(...args);
  } catch (error) {
    if (!raced && name && fs.existsSync(name)) {
      raced = true;
      fs.renameSync(name, `${name}.half`);
      if (put === 'file') fs.writeFileSync(name, 'another member’s file');
    }
    throw error;
  }
};
