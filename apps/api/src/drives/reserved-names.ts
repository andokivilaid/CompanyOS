/**
 * The Files names the config tree takes while `path_access` is on
 * (Drive-style Access Plan A2.1, PR6a; decision AD30, decided 2026-12-11;
 * one config folder since AD81, decided 2026-12-15).
 *
 * With `path_access` on, the Files tree's top folder `/Config` shows the
 * workspace's config, path for path (projects/config-tree.ts). A Drive
 * folder a person could take for it in a listing would list beside it:
 * `config`, `Config.`, `/Ｃonfig`, `/Сonfig` with a Cyrillic `С`, a name
 * with an invisible character or a combining mark in it. A leading dot or
 * underscore keeps a name distinct (`/.config`, `/_config`). So:
 * - the switch of `path_access` to on refuses with 409
 *   `files_reserved_name_taken`, naming the folders, while the Drive holds
 *   one at its top level (`refuseReservedDriveNames`, before the agent
 *   split: nothing changes on refusal);
 * - while the flag is on, the Drive routes refuse to create, rename, move or
 *   share into such a top-level name (same code).
 * The one switch is {@link reservedDriveName}. `/Agents` is the Drive's
 * alone: each agent's own folder (`/Agents/<agent>`, drives/agent-folder.ts),
 * as each person's is `/Users/<name>`.
 *
 * With `config_one_tree` on (One Tree Plan P3), `/Memory` is workspace memory.
 * Its name is taken the same way ({@link reservedMemoryName}): the Drive
 * routes refuse a top-level name that looks like it, and the switch refuses
 * a workspace whose Files already hold such a folder, `/Memory` itself
 * included (projects/one-tree/).
 */
import { WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import { CONFIG_TREE_TOP_FOLDERS } from '../iam/path-access';
import { findProjectDrive, listFolderGrants, readDriveVolume } from './service';
import { listVolumeFiles, type VolumeEntry } from './volumes';

/** The code of every refusal of a reserved name. */
export const FILES_RESERVED_NAME_CODE = 'files_reserved_name_taken';

/** Default-ignorable code points (zero-width spaces and joiners, the soft hyphen, the BOM, variation selectors): invisible in a name. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

/** Combining marks, after NFKD: a dot below or an accent on a letter (`Ag̣ents`). */
const MARKS = /\p{M}/gu;

/** Whitespace, punctuation and symbols at the end of a name (`Agents.`, `agents_`, `Skills!`). */
const TRAILING = /[\s\p{P}\p{S}]+$/u;

/**
 * Letters that look like the Latin letters of `agents`, `skills`,
 * `config` and `memory` (UTS #39 confusables, those letters only): Cyrillic, Greek,
 * Latin small capitals and script variants, Cherokee. Each counts in either
 * case: the map holds its lowercase too.
 */
const LOOKALIKE_LETTERS: Record<string, string> = {
  а: 'a', α: 'a', ɑ: 'a', ᴀ: 'a', Ꭺ: 'a',
  с: 'c', ϲ: 'c', ᴄ: 'c', Ꮯ: 'c',
  е: 'e', ε: 'e', ᴇ: 'e', Ꭼ: 'e',
  ғ: 'f', ϝ: 'f', ꜰ: 'f',
  ɡ: 'g', ԍ: 'g', ց: 'g', ɢ: 'g', Ꮐ: 'g', Ᏻ: 'g',
  і: 'i', ι: 'i', ı: 'i', ɪ: 'i', Ꭵ: 'i',
  к: 'k', κ: 'k', ĸ: 'k', ᴋ: 'k', Ꮶ: 'k',
  ӏ: 'l', ʟ: 'l', Ꮮ: 'l',
  м: 'm', μ: 'm', ᴍ: 'm', ꮇ: 'm', Ꮇ: 'm',
  ո: 'n', η: 'n', ν: 'n', ɴ: 'n',
  о: 'o', ο: 'o', σ: 'o', օ: 'o', ᴏ: 'o',
  г: 'r', ʀ: 'r', ᴦ: 'r', Ꭱ: 'r', Ꮢ: 'r',
  ѕ: 's', ꜱ: 's', Ꮥ: 's', Ꮪ: 's',
  т: 't', τ: 't', ᴛ: 't', Ꭲ: 't',
  у: 'y', ү: 'y', γ: 'y', υ: 'y', ʏ: 'y', Ꭹ: 'y',
};
const LOOKALIKE = new Map(Object.entries(LOOKALIKE_LETTERS).flatMap(([letter, latin]) => [[letter, latin], [letter.toLowerCase(), latin]]));

/**
 * The skeleton of a top-level folder name, as a person reads it in a
 * listing: without invisible characters, NFKD, without combining marks,
 * lowercase, each lookalike letter its Latin letter, without whitespace at
 * either end or punctuation and symbols at the end, with `1`, `i` and `l`
 * one letter and `0` the letter `o`. A leading dot or underscore stays.
 */
function skeletonOf(name: string): string {
  const folded = name.replace(INVISIBLE, '').normalize('NFKD').replace(MARKS, '').toLowerCase();
  const latin = [...folded].map((ch) => LOOKALIKE.get(ch) ?? ch).join('');
  return latin.replace(TRAILING, '').trimStart().replace(/[1il]/g, 'l').replace(/0/g, 'o');
}

const RESERVED = new Set(CONFIG_TREE_TOP_FOLDERS.map((folder) => skeletonOf(folder.slice(1))));

/**
 * Decision AD30 (decided 2026-12-11: the recommended answer): the Drive's top-level folder
 * that Files path `path` is in or names, when a person could take its name
 * for the one the config tree shows while `path_access` is on (`config`,
 * {@link skeletonOf}): `/config` for `/config/notes.md`, `/Ｃonfig`,
 * `/Config.`, `/Сonfig`. Null for any other path, `/.config`, `/_config`,
 * `/Config/agents` and `/Config/skills` included. Every refusal of a reserved
 * name (the switch and the Drive routes) asks this function alone: another
 * answer of AD30 (e.g. allow the names and let the config tree hide the
 * Drive's folder) is a change here.
 */
export function reservedDriveName(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  return top && RESERVED.has(skeletonOf(top)) ? `/${top}` : null;
}

const MEMORY = skeletonOf(WORKSPACE_MEMORY_FOLDER_DIR.slice(1));

/** The top-level folder of `path` when a person could take its name for workspace memory's `/Memory` ({@link skeletonOf}), `/Memory` itself included; null for any other. */
export function memoryFolderName(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  return top && skeletonOf(top) === MEMORY ? `/${top}` : null;
}

/** With one tree: the top-level folder of `path` when it looks like `/Memory` and is not it. */
export function reservedMemoryName(path: string): string | null {
  const name = memoryFolderName(path);
  return name === WORKSPACE_MEMORY_FOLDER_DIR ? null : name;
}

/** The answer of a Drive route that would create a name that looks like `/Memory`: 409, naming the folder. */
export function reservedMemoryNameMessage(folders: readonly string[]): string {
  return `The top folder ${WORKSPACE_MEMORY_FOLDER_DIR} is the workspace's memory, and names that look like it are taken. Files cannot hold ${folders.join(', ')} at its top level: use another name.`;
}

/** The answer of a Drive route that would create a reserved name: 409, naming the folder. */
export function reservedNameMessage(folders: readonly string[]): string {
  const named = folders.join(', ');
  return (
    `With Drive-style access on, the top folder ${CONFIG_TREE_TOP_FOLDERS.join(', ')} shows the workspace's config, and names that look like it are taken. ` +
    `Files cannot hold ${named} at its top level: use another name.`
  );
}

/** The switch of `path_access` to on, refused while the Drive holds a reserved top-level name: the features routes answer 409 with `folders`. */
export class FilesReservedNameError extends Error {
  readonly status = 409 as const;
  readonly code = FILES_RESERVED_NAME_CODE;
  constructor(readonly folders: string[], message?: string) {
    super(
      message ??
      `Files holds ${folders.join(', ')} at its top level. With Drive-style access on, ${CONFIG_TREE_TOP_FOLDERS.join(', ')} shows the workspace's config, and names that look like it are taken. ` +
        'Rename or move those folders first, then turn path_access on again. Nothing was changed.',
    );
    this.name = 'FilesReservedNameError';
  }
}

/** The answer of the two `features` routes for {@link FilesReservedNameError}; null for any other error. */
export function filesReservedNameHttpAnswer(err: unknown): { status: 409; body: Record<string, unknown> } | null {
  if (!(err instanceof FilesReservedNameError)) return null;
  return { status: err.status, body: { error: err.message, code: err.code, folders: err.folders } };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The reserved names a Drive tree holds, in byte order: each top-level name
 * of `top` (a listing of `/`) and of `grants` (Drive grant paths) that
 * {@link reservedDriveName} takes.
 */
export function reservedNamesIn(input: { top: readonly Pick<VolumeEntry, 'path'>[]; grants: readonly string[] }): string[] {
  const names = new Set<string>();
  for (const path of [...input.top.map((e) => e.path), ...input.grants]) {
    const name = reservedDriveName(path);
    if (name) names.add(name);
  }
  return [...names].sort(byText);
}

/**
 * The reserved names the project's Drive holds, in byte order: a top-level
 * entry of its volume (a folder, or a file), and a folder that exists only
 * as a grant so far (`listFolderGrants`, as the Files listing shows it).
 * Empty for a project with no drive or no volume yet. One drive read, one
 * grant read and one listing of `/`.
 */
export async function reservedDriveNamesInUse(projectId: string): Promise<string[]> {
  const drive = await findProjectDrive(projectId);
  if (!drive) return [];
  const [entries, grants] = await Promise.all([readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false), () => []), listFolderGrants(drive)]);
  return reservedNamesIn({ top: entries, grants: grants.map((g) => g.path) });
}

/** Throws {@link FilesReservedNameError} while the project's Drive holds a reserved name ({@link reservedDriveNamesInUse}). */
export async function refuseReservedDriveNames(projectId: string): Promise<void> {
  const folders = await reservedDriveNamesInUse(projectId);
  if (folders.length) throw new FilesReservedNameError(folders);
}
