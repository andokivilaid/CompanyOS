/**
 * Loaded into the CLI process before the CLI (`bun --preload`, `RunOptions.preload`
 * in apps-source-harness.ts). The first time the CLI enters the folder
 * `CHDIR_RACE_NAME` while it is in the folder `CHDIR_RACE_IN` (a real path), a
 * link to `CHDIR_RACE_TO` takes the folder's place just before the CLI enters
 * it: what a member of the workspace can do to the shared project folder
 * between the moment the copy lists a folder and the moment it enters it.
 * The CLI's code is unchanged: this replaces `process.chdir` in the process.
 */
import { renameSync, symlinkSync } from 'node:fs';

const { CHDIR_RACE_NAME: name, CHDIR_RACE_IN: within, CHDIR_RACE_TO: to } = process.env;
const chdir = process.chdir.bind(process);
let raced = false;

process.chdir = (directory: string) => {
  if (!raced && name && to && directory === name && process.cwd() === within) {
    raced = true;
    renameSync(name, `${name}.before`);
    symlinkSync(to, name);
  }
  chdir(directory);
};
