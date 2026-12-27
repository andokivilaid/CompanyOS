import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';

/**
 * `abs` when it stays in `folder` (the root manifest's folder) once links
 * resolve: the real path of its folder, and of `abs` itself when it exists,
 * is `folder` or below it. A path that does not exist yet is checked at its
 * nearest existing folder. Throws otherwise. Every CLI write or delete of a
 * config file passes here first (AD91): `kortix.yaml` itself, an imported
 * file, a resource's own file, a template's files, `validate --fix`. A
 * committed link out of the checkout (`triggers/` → elsewhere, a
 * `kortix.yaml` link) or an absolute path never makes a command create,
 * change or delete a file outside it. The import resolver refuses an import
 * that leads out the same way (manifest-imports.ts).
 */
export function insideFolder(folder: string, abs: string): string {
  const shown = relative(folder, abs).split(sep).join('/');
  const refusal = () => new Error(`${shown || abs} is outside the folder of the manifest (${folder}) through a link or an absolute path. Nothing was written.`);
  if (shown === '' || isAbsolute(shown) || shown === '..' || shown.startsWith('../')) throw refusal();
  const home = realpathSync(folder);
  for (const path of [dirname(abs), abs]) {
    let probe = path;
    while (!present(probe)) probe = dirname(probe);
    let real: string;
    try {
      real = realpathSync(probe);
    } catch {
      throw refusal(); // a link that leads nowhere
    }
    if (real !== home && !real.startsWith(`${home}${sep}`)) throw refusal();
  }
  return abs;
}

/** Whether `path` exists as an entry, a link that leads nowhere included. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
