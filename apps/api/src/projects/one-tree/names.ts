/** How the versions of a switch to one tree are signed, and the two memory folders. */
import { workspaceFolderOf } from '../../drives/project-folder';

export const MOVE_AUTHOR = { kind: 'system', id: 'one-tree', label: 'Kortix' } as const;
export const MOVE_MESSAGE = 'Move the project folder onto the config volume';
/** The version that takes a move back, and the move itself once it was. The git export sends neither (config-git-export/export.ts). */
export const MOVE_UNDONE_MESSAGE = `${MOVE_MESSAGE}: taken back`;
export const MOVE_NOT_KEPT_MESSAGE = `${MOVE_MESSAGE}: not kept`;

export const memoryFolder = { from: workspaceFolderOf({ oneTree: false }).memory, to: workspaceFolderOf({ oneTree: true }).dir } as const;
